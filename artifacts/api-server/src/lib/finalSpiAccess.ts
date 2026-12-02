/**
 * Who may do what on SPI Record Dashboard → Final SPI.
 * - Super Admin: everything (batch list, Preview, Compare, versions and CSV, set the method, Publish), every college.
 * - Admin: view only — batch list, Preview, Compare, versions and CSV — for their own colleges (all when none are set);
 *   no method change and no Publish.
 * - Every other role: nothing.
 */
export interface FinalSpiAccess {
  canView: boolean;
  canEdit: boolean;
  /** The college may be shown / previewed by this user. */
  allows: (college: string) => boolean;
}

export function finalSpiAccess(role: string | undefined, campuses: string[] | undefined): FinalSpiAccess {
  const superadmin = role === "superadmin";
  const admin = role === "admin";
  const own = new Set((superadmin ? [] : campuses ?? []).map((c) => c.trim()).filter(Boolean));
  return {
    canView: superadmin || admin,
    canEdit: superadmin,
    allows: (college) => (superadmin || admin) && (own.size === 0 || own.has(college.trim())),
  };
}
