/**
 * Timing courses built with the route builder (rownative/courses#35 review): calculate-time
 * and course-times accept their `r-…` ids and read them from D1.
 *
 * Who may time a built course: its owner always; any signed-in rower who has the id when it
 * is shared by link or submitted to the library. A private course is "not found" to others.
 *
 * Saved times stay under the `r-…` id whatever happens to the course:
 *   - editing the gates marks earlier times "measured on an earlier version" (courseChanged);
 *     renaming or changing the notes does not;
 *   - deleting the course keeps the rower's times, marked courseDeleted;
 *   - submitting keeps the `r-…` course (now locked, so its gates match its times) next to its
 *     library copy, so the times stay readable under the name.
 */
import type { CourseJson } from './course-validate';

/** Course ids that can be timed: library ids (numeric) and built-course ids. */
export const TIMED_COURSE_ID = '(\\d+|r-[A-Za-z0-9_-]{1,64})';

export function isBuiltCourseId(id: string): boolean {
	return id.startsWith('r-');
}

interface TimingRow {
	athlete_id: string;
	visibility: string;
	course_json: string;
	course_changed_at: string;
}

function mayTime(row: TimingRow, athleteId: string): boolean {
	return row.visibility !== 'private' || row.athlete_id === athleteId;
}

/** The built course with this id, if athleteId may time it. */
export async function loadBuiltCourseForTiming(env: Env, id: string, athleteId: string): Promise<{ course: CourseJson } | { error: string; status: number }> {
	if (!env.DB) return { error: 'Service temporarily unavailable', status: 503 };
	const row = await env.DB.prepare('SELECT athlete_id, visibility, course_json, course_changed_at FROM user_routes WHERE id = ?').bind(id).first<TimingRow>();
	if (!row || !mayTime(row, athleteId)) return { error: 'Course not found', status: 404 };
	return { course: JSON.parse(row.course_json) as CourseJson };
}

/**
 * Add courseName / courseChanged / courseDeleted to saved times on built courses, for My times.
 * Times on library courses are returned unchanged (the site names those from index.json).
 */
export async function describeBuiltCourseTimes<T extends { course_id?: unknown; created_at?: unknown }>(env: Env, athleteId: string, times: T[]): Promise<T[]> {
	const ids = [...new Set(times.map((t) => String(t.course_id ?? '')).filter(isBuiltCourseId))];
	if (!ids.length || !env.DB) return times;
	const rows = new Map<string, TimingRow & { name: string }>();
	for (const id of ids) {
		const row = await env.DB.prepare('SELECT athlete_id, visibility, course_json, course_changed_at FROM user_routes WHERE id = ?').bind(id).first<TimingRow>();
		if (row && mayTime(row, athleteId)) rows.set(id, { ...row, name: (JSON.parse(row.course_json) as CourseJson).name });
	}
	return times.map((t) => {
		const id = String(t.course_id ?? '');
		if (!isBuiltCourseId(id)) return t;
		const row = rows.get(id);
		if (!row) return { ...t, courseDeleted: true };
		return { ...t, courseName: row.name, courseChanged: String(t.created_at ?? '') < row.course_changed_at };
	});
}
