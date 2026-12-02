import assert from "node:assert/strict";
import { test } from "node:test";
import { finalSpiAccess } from "./finalSpiAccess.js";

test("Super Admin: view and edit, every college (campuses ignored)", () => {
  const a = finalSpiAccess("superadmin", ["CDU"]);
  assert.deepEqual([a.canView, a.canEdit, a.allows("Takshasila University")], [true, true, true]);
});

test("Admin: view only; all colleges when none set, else only their own", () => {
  const all = finalSpiAccess("admin", []);
  assert.deepEqual([all.canView, all.canEdit, all.allows("Any College")], [true, false, true]);
  const own = finalSpiAccess("admin", ["Chaitanya Deemed-to-be University "]);
  assert.equal(own.allows("Chaitanya Deemed-to-be University"), true);
  assert.equal(own.allows("Annamacharya University"), false);
});

test("Other roles: nothing", () => {
  for (const role of ["hod", "capability_manager", "boa", "instructor", undefined]) {
    const a = finalSpiAccess(role, []);
    assert.deepEqual([a.canView, a.canEdit, a.allows("CDU")], [false, false, false]);
  }
});
