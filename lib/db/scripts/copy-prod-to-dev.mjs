// Makes the Development database a copy of the Production database: every table in the public schema.
//
// Run in the Replit Shell (where DATABASE_URL is the Development database):
//   1. Add a Replit Secret PROD_DATABASE_URL = the Production database URL (same value as the published app's).
//   2. node lib/db/scripts/copy-prod-to-dev.mjs              -> dry run: shows what would change, writes nothing
//   3. node lib/db/scripts/copy-prod-to-dev.mjs --apply      -> copies
//   Options: --only table1,table2   copy just these tables
//            --skip table1,table2   leave these tables as they are in Development
//
// Production is only READ (one read-only transaction). Development is written in ONE transaction: if anything fails,
// nothing in Development changes. For each copied table, Development rows are replaced by Production rows.
// Tables missing in Development are created from Production's definition; missing columns are added (nothing is
// dropped). Tables that exist only in Development are left alone. Sequences are moved past the copied ids.
import pg from "pg";

const { Client, types } = pg;

// Keep dates, timestamps and JSON exactly as Postgres sends them, so they are written back unchanged.
for (const oid of [1082, 1083, 1114, 1184, 1186, 1266, 114, 3802]) types.setTypeParser(oid, (v) => v);

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const listArg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1].split(",").map((s) => s.trim()).filter(Boolean) : null;
};
const only = listArg("--only");
const skip = new Set(listArg("--skip") ?? []);

const SRC_URL = process.env.PROD_DATABASE_URL;
const DST_URL = process.env.DATABASE_URL;
if (!SRC_URL) throw new Error("PROD_DATABASE_URL is not set. Add it as a Replit Secret (the Production database URL).");
if (!DST_URL) throw new Error("DATABASE_URL is not set (it should be the Development database).");

const hostOf = (url) => {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return "?";
  }
};
if (hostOf(SRC_URL) === hostOf(DST_URL)) throw new Error("PROD_DATABASE_URL and DATABASE_URL are the same database. Stopping.");

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

async function describe(client) {
  const tables = (
    await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    )
  ).rows.map((r) => r.table_name);
  const cols = (
    await client.query(
      `SELECT c.relname AS table_name, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type,
              a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS default_expr,
              a.attidentity AS identity, a.attgenerated AS generated, a.attnum
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
       ORDER BY c.relname, a.attnum`,
    )
  ).rows;
  const byTable = new Map(tables.map((t) => [t, []]));
  for (const c of cols) byTable.get(c.table_name)?.push(c);
  return byTable;
}

async function constraints(client) {
  return (
    await client.query(
      `SELECT c.relname AS table_name, con.conname, con.contype, pg_get_constraintdef(con.oid) AS def, fc.relname AS ref_table
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_class fc ON fc.oid = con.confrelid
       WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'f', 'c')
       ORDER BY c.relname, con.contype`,
    )
  ).rows;
}

async function indexes(client) {
  return (
    await client.query(
      `SELECT i.tablename AS table_name, i.indexname, i.indexdef
       FROM pg_indexes i
       WHERE i.schemaname = 'public'
         AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conname = i.indexname)`,
    )
  ).rows;
}

async function counts(client, tables) {
  const out = new Map();
  for (const t of tables) out.set(t, Number((await client.query(`SELECT COUNT(*)::bigint AS n FROM ${q(t)}`)).rows[0].n));
  return out;
}

const sequenceOf = (defaultExpr) => {
  const m = /nextval\('([^']+)'::regclass\)/.exec(defaultExpr ?? "");
  return m ? m[1] : null;
};

// Parents before children, so foreign keys hold while inserting.
function insertOrder(tables, cons) {
  const set = new Set(tables);
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const c of cons) if (c.contype === "f" && set.has(c.table_name) && set.has(c.ref_table) && c.ref_table !== c.table_name) deps.get(c.table_name).add(c.ref_table);
  const done = [];
  const seen = new Set();
  const visit = (t, stack = new Set()) => {
    if (seen.has(t)) return;
    if (stack.has(t)) return; // a cycle: keep going, the copy reports any failure
    stack.add(t);
    for (const d of deps.get(t)) visit(d, stack);
    seen.add(t);
    done.push(t);
  };
  for (const t of tables) visit(t);
  return done;
}

async function main() {
  const src = new Client({ connectionString: SRC_URL });
  const dst = new Client({ connectionString: DST_URL });
  await src.connect();
  await dst.connect();
  console.log(`FROM (Production, read only): ${hostOf(SRC_URL)}`);
  console.log(`TO   (Development):           ${hostOf(DST_URL)}`);
  console.log(apply ? "Mode: APPLY (Development will be changed)\n" : "Mode: DRY RUN (nothing will be written)\n");

  await src.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  // One query at a time per connection (pg queues overlapping queries but warns).
  const srcTables = await describe(src);
  const srcCons = await constraints(src);
  const srcIdx = await indexes(src);
  const dstTables = await describe(dst);

  let tables = [...srcTables.keys()];
  if (only) {
    const unknown = only.filter((t) => !srcTables.has(t));
    if (unknown.length) throw new Error(`Not in Production: ${unknown.join(", ")}`);
    tables = only;
  }
  tables = tables.filter((t) => !skip.has(t));
  const devOnly = [...dstTables.keys()].filter((t) => !srcTables.has(t));

  const srcCounts = await counts(src, tables);
  const dstCounts = await counts(dst, tables.filter((t) => dstTables.has(t)));

  const plan = tables.map((t) => {
    const missingTable = !dstTables.has(t);
    const dstCols = new Set((dstTables.get(t) ?? []).map((c) => c.column_name));
    const missingCols = missingTable ? [] : srcTables.get(t).filter((c) => !dstCols.has(c.column_name)).map((c) => c.column_name);
    return { table: t, prod: srcCounts.get(t), dev: missingTable ? null : dstCounts.get(t), missingTable, missingCols };
  });

  console.table(
    plan.map((p) => ({
      table: p.table,
      "Prod rows": p.prod,
      "Dev rows now": p.dev ?? "(no table)",
      change: p.missingTable ? "create table + copy" : p.missingCols.length ? `add columns ${p.missingCols.join(", ")} + copy` : "replace rows",
    })),
  );
  if (skip.size) console.log(`Skipped (left as is in Development): ${[...skip].join(", ")}`);
  if (devOnly.length) console.log(`Only in Development (left as is): ${devOnly.join(", ")}`);

  if (!apply) {
    console.log("\nDry run: nothing written. Run again with --apply to copy.");
    await src.query("ROLLBACK");
    await src.end();
    await dst.end();
    return;
  }

  await dst.query("BEGIN");
  try {
    // 1. Sequences and tables missing in Development, then missing columns.
    for (const p of plan) {
      const cols = srcTables.get(p.table);
      for (const c of cols) {
        const seq = sequenceOf(c.default_expr);
        if (seq) await dst.query(`CREATE SEQUENCE IF NOT EXISTS ${seq}`);
      }
      if (p.missingTable) {
        const colDefs = cols.map((c) => {
          let def = `${q(c.column_name)} ${c.type}`;
          if (c.identity === "a") def += " GENERATED ALWAYS AS IDENTITY";
          else if (c.identity === "d") def += " GENERATED BY DEFAULT AS IDENTITY";
          else if (c.generated === "s") def += ` GENERATED ALWAYS AS (${c.default_expr}) STORED`;
          else if (c.default_expr) def += ` DEFAULT ${c.default_expr}`;
          if (c.not_null) def += " NOT NULL";
          return def;
        });
        const keys = srcCons.filter((k) => k.table_name === p.table && (k.contype === "p" || k.contype === "u" || k.contype === "c")).map((k) => `CONSTRAINT ${q(k.conname)} ${k.def}`);
        await dst.query(`CREATE TABLE ${q(p.table)} (${[...colDefs, ...keys].join(", ")})`);
      } else {
        for (const name of p.missingCols) {
          const c = cols.find((x) => x.column_name === name);
          const def = c.default_expr && c.generated !== "s" ? ` DEFAULT ${c.default_expr}` : "";
          await dst.query(`ALTER TABLE ${q(p.table)} ADD COLUMN IF NOT EXISTS ${q(name)} ${c.type}${def}`);
        }
      }
    }
    // Foreign keys and indexes of the tables just created.
    for (const p of plan.filter((x) => x.missingTable)) {
      for (const k of srcCons.filter((x) => x.table_name === p.table && x.contype === "f")) {
        if (plan.some((x) => x.table === k.ref_table) || dstTables.has(k.ref_table)) await dst.query(`ALTER TABLE ${q(p.table)} ADD CONSTRAINT ${q(k.conname)} ${k.def}`);
      }
      for (const ix of srcIdx.filter((x) => x.table_name === p.table)) await dst.query(ix.indexdef.replace(/^CREATE (UNIQUE )?INDEX /, "CREATE $1INDEX IF NOT EXISTS "));
    }

    // 2. Empty the copied tables together (fails, and changes nothing, if a Development-only table points at one).
    const existing = plan.filter((p) => !p.missingTable).map((p) => q(p.table));
    if (existing.length) await dst.query(`TRUNCATE ${existing.join(", ")}`);

    // 3. Copy rows, parents first.
    const order = insertOrder(tables, srcCons);
    for (const t of order) {
      const cols = srcTables.get(t).filter((c) => c.generated !== "s");
      const names = cols.map((c) => q(c.column_name)).join(", ");
      const overriding = cols.some((c) => c.identity === "a") ? " OVERRIDING SYSTEM VALUE" : "";
      const batch = Math.max(1, Math.min(1000, Math.floor(60000 / cols.length)));
      const cursor = `c_${Math.random().toString(36).slice(2, 10)}`;
      await src.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT ${names} FROM ${q(t)}`);
      let copied = 0;
      for (;;) {
        const { rows } = await src.query({ text: `FETCH ${batch} FROM ${cursor}`, rowMode: "array" });
        if (!rows.length) break;
        const values = rows.map((_, r) => `(${cols.map((__, i) => `$${r * cols.length + i + 1}`).join(", ")})`);
        await dst.query(`INSERT INTO ${q(t)} (${names})${overriding} VALUES ${values.join(", ")}`, rows.flat());
        copied += rows.length;
      }
      await src.query(`CLOSE ${cursor}`);
      if (copied !== srcCounts.get(t)) throw new Error(`${t}: copied ${copied} rows, Production has ${srcCounts.get(t)}`);
      process.stdout.write(`  ${t}: ${copied} rows\n`);
    }

    // 4. Move sequences past the copied ids.
    for (const t of tables) {
      for (const c of srcTables.get(t)) {
        const seq = sequenceOf(c.default_expr) ?? (c.identity ? (await dst.query(`SELECT pg_get_serial_sequence($1, $2) AS s`, [`public.${q(t)}`, c.column_name])).rows[0].s : null);
        if (!seq) continue;
        await dst.query(`SELECT setval($1, COALESCE((SELECT MAX(${q(c.column_name)}) FROM ${q(t)}), 1), (SELECT MAX(${q(c.column_name)}) FROM ${q(t)}) IS NOT NULL)`, [seq]);
      }
    }

    // 5. Check every table before committing.
    const after = await counts(dst, tables);
    const wrong = tables.filter((t) => after.get(t) !== srcCounts.get(t));
    if (wrong.length) throw new Error(`Row counts differ after copy: ${wrong.join(", ")}`);
    await dst.query("COMMIT");
    console.log(`\nDone: ${tables.length} tables copied, row counts match Production.`);
  } catch (err) {
    await dst.query("ROLLBACK").catch(() => undefined);
    console.error("\nFailed, Development was NOT changed:", err.message);
    process.exitCode = 1;
  } finally {
    await src.query("ROLLBACK").catch(() => undefined);
    await src.end();
    await dst.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
