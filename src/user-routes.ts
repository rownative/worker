/**
 * Rower-built courses from the rownative.icu route builder (rownative/courses#34).
 *
 *   GET    /api/me/routes                 list mine
 *   POST   /api/me/routes                 save { course, visibility, params }
 *   GET    /api/me/routes/{id}            read one of mine
 *   PUT    /api/me/routes/{id}            update course / visibility / params
 *   DELETE /api/me/routes/{id}            delete (a submitted course too: its library PR stays)
 *   POST   /api/me/routes/{id}/submit     open a library PR with the course JSON
 *   GET    /api/routes/{id}[.kml|.gpx]    public for link/submitted (CORS *), owner-only for private
 *
 * A submitted course is locked while its library PR is open or merged; if the PR is closed
 * unmerged it goes back to private, so the rower can edit, resubmit or delete it.
 * in_crewnerd chooses whether a course rides along in the rower's CrewNerd file.
 *
 * Every course is normalised and checked with the validate_course.py rules (errors and
 * warnings both refuse), so whatever is stored or downloaded passes the library's PR check.
 */
import { isNameAllowed } from './content-filter';
import { courseKmlFolder, courseToGpx, courseToKml } from './course-export';
import {
	polygonCentroid,
	polygonChainLengthM,
	stripDuplicateClosingVertex,
	validateCourse,
	type CourseJson,
	type CourseJsonPolygon,
	type LatLon,
} from './course-validate';

export type Visibility = 'private' | 'link' | 'public' | 'submitted';

/** The settings a rower may choose; 'submitted' is set by submitting. */
const CHOOSABLE: ReadonlySet<unknown> = new Set(['private', 'link', 'public']);
const VISIBILITY_ERROR = 'visibility must be private, link or public';
/** At most this many courses in the public list (newest first). */
const MAX_LISTED = 2000;

export const MAX_ROUTES_PER_ATHLETE = 100;
export const MAX_ROUTE_BODY_BYTES = 1024 * 1024;
const MAX_POLYGONS = 300;
const MAX_POLYGON_POINTS = 64;
const MAX_PATH_POINTS = 5000;
const ROUTE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const BUILDER_SUBMITTED_BY = 'rownative.icu route builder';

export interface OpenPrResult {
	ok: boolean;
	prUrl?: string;
	error?: string;
}

export type PrState = 'open' | 'merged' | 'closed' | 'unknown';

/** At most this many submitted courses have their PR checked per list request. */
const MAX_PR_CHECKS_PER_LIST = 10;

export interface UserRouteDeps {
	getAthleteId(request: Request): Promise<string | null>;
	corsHeaders(request: Request): Record<string, string>;
	/** Next free numeric library id (courses/{id}.json). */
	nextLibraryId(): Promise<string>;
	/** Open the library PR for a course (JSON + KML). */
	openLibraryPr(course: CourseJson, kml: string): Promise<OpenPrResult>;
	/** State of a library PR by its URL; 'unknown' when GitHub can't say. */
	prState(prUrl: string): Promise<PrState>;
}

interface RouteRow {
	id: string;
	athlete_id: string;
	visibility: Visibility;
	course_json: string;
	params_json: string | null;
	pr_url: string | null;
	library_id: string | null;
	in_crewnerd: number;
	course_changed_at: string;
	created_at: string;
	updated_at: string;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}

/** Random, unguessable id: a `link` course is shared by knowing it. */
export function newRouteId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(9));
	const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
	let s = 'r-';
	for (const b of bytes) s += alphabet[b % 36] + alphabet[(b >> 4) % 36];
	return s.slice(0, 16);
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function cleanPoint(p: unknown): LatLon | null {
	if (!p || typeof p !== 'object') return null;
	const lat = num((p as Record<string, unknown>).lat);
	const lon = num((p as Record<string, unknown>).lon);
	if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
	return { lat: round6(lat), lon: round6(lon) };
}

/**
 * Keep only schema fields, cap sizes, and recompute what the server owns: id, status,
 * submitted_by, distance_m (the centroid chain) and the centre. Returns an error string or the course.
 */
export function normaliseBuiltCourse(raw: unknown, id: string): CourseJson | string {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'course must be an object';
	const c = raw as Record<string, unknown>;
	const name = typeof c.name === 'string' ? c.name.trim().slice(0, 120) : '';
	if (!name) return 'The course needs a name';
	const nameCheck = isNameAllowed(name);
	if (!nameCheck.allowed) return 'Please choose a different course name';
	const country = typeof c.country === 'string' ? c.country.trim().slice(0, 60) : '';
	if (!country) return 'The course needs a country';
	const notes = typeof c.notes === 'string' ? c.notes.trim().slice(0, 2000) : '';
	if (!Array.isArray(c.polygons) || c.polygons.length < 2) return 'At least two polygons required';
	if (c.polygons.length > MAX_POLYGONS) return `At most ${MAX_POLYGONS} gates`;
	const polygons: CourseJsonPolygon[] = [];
	for (let i = 0; i < c.polygons.length; i++) {
		const p = c.polygons[i] as Record<string, unknown> | null;
		if (!p || !Array.isArray(p.points) || p.points.length < 3 || p.points.length > MAX_POLYGON_POINTS) return `Polygon ${i}: 3 to ${MAX_POLYGON_POINTS} points required`;
		const points = p.points.map(cleanPoint);
		if (points.some((q) => q === null)) return `Polygon ${i}: every point needs a numeric lat and lon`;
		const order = num(p.order);
		polygons.push({ name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 40) : `Gate ${i}`, order: order === null ? i : order, points: points as LatLon[] });
	}
	polygons.sort((a, b) => a.order - b.order);
	polygons.forEach((p, i) => (p.order = i));
	let path: LatLon[] | undefined;
	if (c.path !== undefined && c.path !== null) {
		if (!Array.isArray(c.path) || c.path.length < 2 || c.path.length > MAX_PATH_POINTS) return `path: 2 to ${MAX_PATH_POINTS} points required`;
		const pts = c.path.map(cleanPoint);
		if (pts.some((q) => q === null)) return 'path: every point needs a numeric lat and lon';
		path = pts as LatLon[];
	}
	const cs = polygons.map((p) => polygonCentroid(stripDuplicateClosingVertex(p.points)));
	const course: CourseJson = {
		id,
		name,
		country,
		center_lat: round6(cs.reduce((s, q) => s + q.lat, 0) / cs.length),
		center_lon: round6(cs.reduce((s, q) => s + q.lon, 0) / cs.length),
		distance_m: Math.round(polygonChainLengthM(polygons)),
		status: 'provisional',
		submitted_by: BUILDER_SUBMITTED_BY,
		polygons,
	};
	if (notes) course.notes = notes;
	if (path) course.path = path;
	return course;
}

/** Normalise then validate; returns the course or a message the rower can act on. */
export function checkBuiltCourse(raw: unknown, id: string): { course: CourseJson } | { error: string } {
	const course = normaliseBuiltCourse(raw, id);
	if (typeof course === 'string') return { error: course };
	const v = validateCourse(course);
	if (!v.ok) return { error: `Course check failed: ${v.error}` };
	if (v.warnings.length) return { error: `Course check failed: ${v.warnings.join('; ')}` };
	return { course };
}

function toApi(row: RouteRow) {
	return {
		id: row.id,
		visibility: row.visibility,
		course: JSON.parse(row.course_json) as CourseJson,
		params: row.params_json ? JSON.parse(row.params_json) : null,
		prUrl: row.pr_url,
		libraryId: row.library_id,
		inCrewnerd: row.in_crewnerd !== 0,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function cleanParams(raw: unknown): string | null {
	if (raw === undefined || raw === null) return null;
	const s = JSON.stringify(raw);
	return s.length <= 20_000 ? s : null;
}

async function readJson(request: Request): Promise<Record<string, unknown> | Response> {
	const len = Number(request.headers.get('Content-Length') ?? '0');
	if (len > MAX_ROUTE_BODY_BYTES) return json({ error: 'Course too large (max 1 MB)' }, 413);
	const text = await request.text();
	if (text.length > MAX_ROUTE_BODY_BYTES) return json({ error: 'Course too large (max 1 MB)' }, 413);
	try {
		const body = JSON.parse(text) as unknown;
		if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
		return body as Record<string, unknown>;
	} catch {
		return json({ error: 'Expected a JSON object' }, 400);
	}
}

async function getRow(env: Env, id: string): Promise<RouteRow | null> {
	return (await env.DB!.prepare('SELECT * FROM user_routes WHERE id = ?').bind(id).first<RouteRow>()) ?? null;
}

/**
 * The rower's own built courses as KML folders, for the CrewNerd liked-courses bundle: those
 * they left switched on, less any submitted course whose library copy they already like.
 */
export async function builtRouteKmlFolders(env: Env, athleteId: string, likedIds: Set<string>): Promise<string[]> {
	if (!env.DB) return [];
	try {
		const { results } = await env.DB.prepare('SELECT course_json, library_id FROM user_routes WHERE athlete_id = ? AND in_crewnerd = 1 ORDER BY updated_at DESC')
			.bind(athleteId)
			.all<{ course_json: string; library_id: string | null }>();
		return (results ?? [])
			.filter((r) => !(r.library_id && likedIds.has(r.library_id)))
			.map((r) => courseKmlFolder(JSON.parse(r.course_json) as CourseJson, { crewnerd: true }));
	} catch {
		return [];
	}
}

/** Same gates (names, order, points)? Renaming the course or editing notes doesn't change them. */
function sameGates(a: CourseJson, b: CourseJson): boolean {
	return JSON.stringify(a.polygons) === JSON.stringify(b.polygons);
}

/**
 * A submitted course whose library PR was closed unmerged goes back to private, so the rower
 * can edit, resubmit or delete it (review: a submitted course stays locked otherwise).
 */
async function unlockIfPrClosed(env: Env, row: RouteRow, deps: UserRouteDeps): Promise<RouteRow> {
	if (row.visibility !== 'submitted' || !row.pr_url) return row;
	if ((await deps.prState(row.pr_url)) !== 'closed') return row;
	const now = new Date().toISOString();
	await env.DB!.prepare("UPDATE user_routes SET visibility = 'private', pr_url = NULL, library_id = NULL, updated_at = ? WHERE id = ?").bind(now, row.id).run();
	return { ...row, visibility: 'private', pr_url: null, library_id: null, updated_at: now };
}

/**
 * Submit a course JSON to the library: assign a library id and open the PR.
 * Shared by /api/me/routes/{id}/submit and the JSON form of /api/courses/submit.
 */
export async function submitCourseJsonToLibrary(raw: unknown, deps: UserRouteDeps): Promise<{ prUrl: string; libraryId: string } | { error: string; status: number }> {
	const libraryId = await deps.nextLibraryId();
	const checked = checkBuiltCourse(raw, libraryId);
	if ('error' in checked) return { error: checked.error, status: 400 };
	const pr = await deps.openLibraryPr(checked.course, courseToKml(checked.course, { crewnerd: true }));
	if (!pr.ok || !pr.prUrl) return { error: pr.error ?? 'Failed to create pull request', status: 502 };
	return { prUrl: pr.prUrl, libraryId };
}

/**
 * GET /api/routes: the courses rowers chose to list for everyone, as map entries in the
 * library index's shape (no gates, no athlete id). Public, CORS *.
 */
async function listPublicRoutes(env: Env): Promise<Response> {
	const cors = { 'Access-Control-Allow-Origin': '*' };
	if (!env.DB) return json({ error: 'Service temporarily unavailable' }, 503, cors);
	const { results } = await env.DB.prepare("SELECT id, course_json FROM user_routes WHERE visibility = 'public' ORDER BY updated_at DESC LIMIT ?")
		.bind(MAX_LISTED)
		.all<{ id: string; course_json: string }>();
	const courses = (results ?? []).map((r) => {
		const c = JSON.parse(r.course_json) as CourseJson;
		return {
			id: r.id,
			name: c.name,
			country: c.country,
			notes: c.notes ?? '',
			distance_m: c.distance_m,
			center_lat: c.center_lat,
			center_lon: c.center_lon,
			status: 'built',
			built: true,
			visibility: 'public',
		};
	});
	return new Response(JSON.stringify({ courses }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...cors } });
}

/** GET /api/routes/{id}[.json|.kml|.gpx]: anyone for link and submitted courses, the owner for private ones. */
async function servePublicRoute(request: Request, env: Env, id: string, ext: string, deps: UserRouteDeps): Promise<Response> {
	if (!env.DB) return json({ error: 'Service temporarily unavailable' }, 503);
	const notFound = () => json({ error: 'Not found' }, 404, { 'Access-Control-Allow-Origin': '*' });
	const row = await getRow(env, id);
	if (!row) return notFound();
	const isPublic = row.visibility !== 'private';
	if (!isPublic && (await deps.getAthleteId(request)) !== row.athlete_id) return notFound();
	// Public courses: any origin, never credentials. Private: the owner on rownative.icu only.
	const cors: Record<string, string> = isPublic ? { 'Access-Control-Allow-Origin': '*' } : deps.corsHeaders(request);
	const course = JSON.parse(row.course_json) as CourseJson;
	const cache = isPublic ? 'public, max-age=60' : 'private, no-store';
	if (ext === 'kml') {
		return new Response(courseToKml(course), { headers: { 'Content-Type': 'application/vnd.google-earth.kml+xml', 'Content-Disposition': `attachment; filename="${row.id}.kml"`, 'Cache-Control': cache, ...cors } });
	}
	if (ext === 'gpx') {
		return new Response(courseToGpx(course), { headers: { 'Content-Type': 'application/gpx+xml', 'Content-Disposition': `attachment; filename="${row.id}.gpx"`, 'Cache-Control': cache, ...cors } });
	}
	return new Response(JSON.stringify(course, null, 2), { headers: { 'Content-Type': 'application/json', 'Cache-Control': cache, ...cors } });
}

/** GET /api/me/routes. Submitted courses are re-checked against their PR, a few per request. */
async function listRoutes(env: Env, db: D1Database, athleteId: string, deps: UserRouteDeps, cors: Record<string, string>): Promise<Response> {
	const { results } = await db.prepare('SELECT * FROM user_routes WHERE athlete_id = ? ORDER BY updated_at DESC').bind(athleteId).all<RouteRow>();
	let checks = 0;
	const rows: RouteRow[] = [];
	for (const r of results ?? []) {
		const due = r.visibility === 'submitted' && checks < MAX_PR_CHECKS_PER_LIST;
		if (due) checks++;
		rows.push(due ? await unlockIfPrClosed(env, r, deps) : r);
	}
	return json({ routes: rows.map(toApi) }, 200, cors);
}

/** POST /api/me/routes: save a new course, private or by link. */
async function createRoute(request: Request, env: Env, db: D1Database, athleteId: string, cors: Record<string, string>): Promise<Response> {
	const body = await readJson(request);
	if (body instanceof Response) return body;
	const count = await db.prepare('SELECT COUNT(*) AS n FROM user_routes WHERE athlete_id = ?').bind(athleteId).first<{ n: number }>();
	if ((count?.n ?? 0) >= MAX_ROUTES_PER_ATHLETE) return json({ error: `You can keep up to ${MAX_ROUTES_PER_ATHLETE} built courses. Delete one first.` }, 409, cors);
	const visibility = body.visibility === undefined ? 'private' : CHOOSABLE.has(body.visibility) ? (body.visibility as Visibility) : null;
	if (!visibility) return json({ error: VISIBILITY_ERROR }, 400, cors);
	const id = newRouteId();
	const checked = checkBuiltCourse(body.course, id);
	if ('error' in checked) return json({ error: checked.error }, 400, cors);
	const now = new Date().toISOString();
	await db
		.prepare('INSERT INTO user_routes (id, athlete_id, visibility, course_json, params_json, course_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
		.bind(id, athleteId, visibility, JSON.stringify(checked.course), cleanParams(body.params), now, now, now)
		.run();
	const row = await getRow(env, id);
	return json({ route: toApi(row!) }, 201, cors);
}

/** POST /api/me/routes/{id}/submit: open a library PR from the course. */
async function submitRoute(env: Env, db: D1Database, row: RouteRow, deps: UserRouteDeps, cors: Record<string, string>): Promise<Response> {
	if (row.visibility === 'submitted') return json({ error: 'Already submitted', prUrl: row.pr_url }, 409, cors);
	const res = await submitCourseJsonToLibrary(JSON.parse(row.course_json), deps);
	if ('error' in res) return json({ error: res.error }, res.status, cors);
	await db
		.prepare("UPDATE user_routes SET visibility = 'submitted', pr_url = ?, library_id = ?, updated_at = ? WHERE id = ?")
		.bind(res.prUrl, res.libraryId, new Date().toISOString(), row.id)
		.run();
	return json({ prUrl: res.prUrl, route: toApi((await getRow(env, row.id))!) }, 200, cors);
}

/**
 * PUT /api/me/routes/{id}: change the course, visibility, params or CrewNerd choice. A
 * submitted course keeps its course and visibility. course_changed_at moves only when the
 * gates change, so saved times know whether they were measured on the current gates.
 */
async function updateRoute(request: Request, env: Env, db: D1Database, row: RouteRow, cors: Record<string, string>): Promise<Response> {
	const body = await readJson(request);
	if (body instanceof Response) return body;
	let visibility: Visibility = row.visibility;
	if (body.visibility !== undefined) {
		if (row.visibility === 'submitted') return json({ error: 'A submitted course stays public' }, 409, cors);
		if (!CHOOSABLE.has(body.visibility)) return json({ error: VISIBILITY_ERROR }, 400, cors);
		visibility = body.visibility as Visibility;
	}
	let courseJson = row.course_json;
	const now = new Date().toISOString();
	let changedAt = row.course_changed_at;
	if (body.course !== undefined) {
		if (row.visibility === 'submitted') return json({ error: 'A submitted course follows the library update flow' }, 409, cors);
		const checked = checkBuiltCourse(body.course, row.id);
		if ('error' in checked) return json({ error: checked.error }, 400, cors);
		if (!sameGates(checked.course, JSON.parse(row.course_json) as CourseJson)) changedAt = now;
		courseJson = JSON.stringify(checked.course);
	}
	let inCrewnerd = row.in_crewnerd;
	if (body.inCrewnerd !== undefined) {
		if (typeof body.inCrewnerd !== 'boolean') return json({ error: 'inCrewnerd must be true or false' }, 400, cors);
		inCrewnerd = body.inCrewnerd ? 1 : 0;
	}
	const params = body.params !== undefined ? cleanParams(body.params) : row.params_json;
	await db
		.prepare('UPDATE user_routes SET visibility = ?, course_json = ?, params_json = ?, in_crewnerd = ?, course_changed_at = ?, updated_at = ? WHERE id = ?')
		.bind(visibility, courseJson, params, inCrewnerd, changedAt, now, row.id)
		.run();
	return json({ route: toApi((await getRow(env, row.id))!) }, 200, cors);
}

/** Handles the routes above; returns null when the path is not one of them. */
export async function handleUserRoutes(request: Request, env: Env, path: string, deps: UserRouteDeps): Promise<Response | null> {
	const method = request.method;

	if (path === '/api/routes' || path === '/api/routes/') {
		if (method !== 'GET' && method !== 'HEAD') return null;
		return listPublicRoutes(env);
	}

	const pub = path.match(/^\/api\/routes\/([A-Za-z0-9_-]{1,128})(?:\.(json|kml|gpx))?\/?$/);
	if (pub) {
		if (method !== 'GET' && method !== 'HEAD') return null;
		return servePublicRoute(request, env, pub[1], pub[2] ?? 'json', deps);
	}

	if (path !== '/api/me/routes' && path !== '/api/me/routes/' && !path.startsWith('/api/me/routes/')) return null;
	const cors = deps.corsHeaders(request);
	const athleteId = await deps.getAthleteId(request);
	if (!athleteId) return json({ error: 'Sign in with intervals.icu to save courses' }, 401, cors);
	if (!env.DB) return json({ error: 'Service temporarily unavailable' }, 503, cors);
	const db = env.DB;

	if (path === '/api/me/routes' || path === '/api/me/routes/') {
		if (method === 'GET') return listRoutes(env, db, athleteId, deps, cors);
		if (method === 'POST') return createRoute(request, env, db, athleteId, cors);
		return json({ error: 'Method not allowed' }, 405, cors);
	}

	const m = path.match(/^\/api\/me\/routes\/([A-Za-z0-9_-]{1,128})(\/submit)?\/?$/);
	if (!m || !ROUTE_ID_RE.test(m[1])) return json({ error: 'Not found' }, 404, cors);
	const stored = await getRow(env, m[1]);
	if (!stored || stored.athlete_id !== athleteId) return json({ error: 'Not found' }, 404, cors);
	if (method === 'DELETE' && !m[2]) {
		// Allowed for a submitted course too: it removes the rower's copy, the library PR stays.
		await db.prepare('DELETE FROM user_routes WHERE id = ?').bind(stored.id).run();
		return json({ deleted: stored.id }, 200, cors);
	}
	const row = await unlockIfPrClosed(env, stored, deps);
	if (m[2]) return method === 'POST' ? submitRoute(env, db, row, deps, cors) : json({ error: 'Method not allowed' }, 405, cors);
	if (method === 'GET') return json({ route: toApi(row) }, 200, cors);
	if (method === 'PUT') return updateRoute(request, env, db, row, cors);
	return json({ error: 'Method not allowed' }, 405, cors);
}
