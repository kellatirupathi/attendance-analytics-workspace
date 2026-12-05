/**
 * Which courses of a batch's semester had a Final Skill Assessment (Final SPI tab → "Final Skill Assessment" column).
 *
 * Final SPI counts only courses with an FSA, so a batch where FSA was held for 3 of 6 courses would get an SPI from
 * those 3 alone. This shows that before anyone publishes, and Publish asks for an explicit OK in that case.
 *
 * - Semester courses = the courses on the batch's saved reports for that semester that at least half of its students
 *   have (drops a stray course one student carries from a section move).
 * - Held = a semester course that some FSA course code of that college + batch + semester is mapped to
 *   (Assessment Mapping). An FSA code with no mapping is "not mapped": held, but Final SPI can't use it yet.
 * Pure: the store passes the data in.
 */

export interface ReportCourseCount {
  course: string;
  students: number;
}

export interface FinalCourseCoverage {
  /** Semester courses, in name order. */
  courses: string[];
  held: string[];
  notHeld: string[];
  /** FSA course codes with no report course mapped (Assessment Mapping). */
  notMapped: string[];
}

const plain = (s: string) => s.trim().toLowerCase();

export function finalCourseCoverage(
  reportCourses: ReportCourseCount[],
  totalStudents: number,
  fsaCodes: string[],
  mappedCourse: (fsaCode: string) => string | null,
): FinalCourseCoverage {
  const byName = new Map<string, { name: string; students: number }>();
  for (const c of reportCourses) {
    const name = c.course.trim();
    if (!name) continue;
    const prev = byName.get(plain(name));
    if (prev) prev.students += c.students;
    else byName.set(plain(name), { name, students: c.students });
  }
  const courses = [...byName.values()]
    .filter((c) => totalStudents > 0 && c.students * 2 >= totalStudents)
    .map((c) => c.name)
    .sort((a, b) => a.localeCompare(b));

  const heldKeys = new Set<string>();
  const notMapped = new Set<string>();
  for (const raw of fsaCodes) {
    const code = raw.trim();
    if (!code) continue;
    const course = mappedCourse(code);
    if (course) heldKeys.add(plain(course));
    else notMapped.add(code);
  }
  return {
    courses,
    held: courses.filter((c) => heldKeys.has(plain(c))),
    notHeld: courses.filter((c) => !heldKeys.has(plain(c))),
    notMapped: [...notMapped].sort(),
  };
}

/** True when every semester course had an FSA (or the batch has no saved reports to compare with). */
export function coverageComplete(c: FinalCourseCoverage | null | undefined): boolean {
  return !c || c.courses.length === 0 || c.notHeld.length === 0;
}
