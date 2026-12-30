import { env, applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { builtRouteKmlFolders, checkBuiltCourse, normaliseBuiltCourse, newRouteId, BUILDER_SUBMITTED_BY } from '../src/user-routes';
import { loadBuiltCourseForTiming } from '../src/course-timing';
import { polygonChainLengthM, validateCourse, type CourseJson } from '../src/course-validate';
import { courseToGpx, courseToKml } from '../src/course-export';
import fixture from './fixtures/built-course.json';

const course = () => structuredClone(fixture) as unknown as CourseJson;

async function call(path: string, init?: RequestInit, e: Env = env) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request('https://rownative.icu' + path, init), e, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

/** CrewNerd-style API key: athleteId.HMAC-SHA256(athleteId), url-safe base64. */
async function apiKey(athleteId: string): Promise<string> {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.TOKEN_ENCRYPTION_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(athleteId)));
	return `ApiKey ${athleteId}.${btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')}`;
}

const as = async (athleteId: string, init: RequestInit = {}): Promise<RequestInit> => ({
	...init,
	headers: { Authorization: await apiKey(athleteId), 'Content-Type': 'application/json', ...(init.headers ?? {}) },
});

async function save(athleteId: string, body: unknown) {
	return call('/api/me/routes', await as(athleteId, { method: 'POST', body: JSON.stringify(body) }));
}

beforeEach(async () => {
	await applyD1Migrations(env.DB!, env.TEST_MIGRATIONS);
	await env.DB!.prepare('DELETE FROM user_routes').run();
	await env.DB!.prepare('DELETE FROM course_times').run();
});
afterEach(() => vi.restoreAllMocks());

describe('normalising a built course', () => {
	it('keeps schema fields only and recomputes what the server owns', () => {
		const raw = { ...course(), id: 'evil', status: 'established', submitted_by: 'someone', distance_m: 5, extra: 'x' };
		const out = normaliseBuiltCourse(raw, 'r-abc');
		expect(typeof out).toBe('object');
		const c = out as CourseJson;
		expect(c.id).toBe('r-abc');
		expect(c.status).toBe('provisional');
		expect(c.submitted_by).toBe(BUILDER_SUBMITTED_BY);
		expect(c.distance_m).toBe(Math.round(polygonChainLengthM(c.polygons)));
		expect(c.distance_m).toBe(777); // validate_course.py polygon_chain_length_m: 776.8
		expect('extra' in c).toBe(false);
		expect(validateCourse(c)).toMatchObject({ ok: true, warnings: [] });
	});

	it('refuses what the library check would refuse', () => {
		expect(checkBuiltCourse({ ...course(), polygons: course().polygons.slice(0, 1) }, 'r-x')).toEqual({ error: 'At least two polygons required' });
		expect(checkBuiltCourse({ ...course(), name: '' }, 'r-x')).toEqual({ error: 'The course needs a name' });
		const far = course();
		far.path = far.path!.map((p) => ({ lat: p.lat + 0.05, lon: p.lon }));
		const res = checkBuiltCourse(far, 'r-x');
		expect('error' in res && res.error).toMatch(/path/i);
		const bad = course();
		(bad.polygons[0].points[0] as unknown as { lat: string }).lat = 'x';
		expect('error' in checkBuiltCourse(bad, 'r-x')).toBe(true);
	});

	it('makes unguessable ids', () => {
		const ids = new Set(Array.from({ length: 50 }, newRouteId));
		expect(ids.size).toBe(50);
		for (const id of ids) expect(id).toMatch(/^r-[a-z0-9]{14}$/);
	});
});

describe('exports', () => {
	it('writes KML with one Placemark per gate plus the path, and GPX with the path', () => {
		const kml = courseToKml(course());
		expect(kml.match(/<Placemark>/g)?.length).toBe(fixture.polygons.length + 1);
		expect(kml).toContain('<name>Charles - BU Bridge to Weeks</name>');
		const gpx = courseToGpx(course());
		expect(gpx.match(/<rtept /g)?.length ?? gpx.match(/<trkpt /g)?.length).toBe(fixture.path.length);
	});
});

describe('/api/me/routes', () => {
	it('needs a signed-in rower', async () => {
		expect((await call('/api/me/routes')).status).toBe(401);
		expect((await call('/api/me/routes', { method: 'POST', body: '{}' })).status).toBe(401);
	});

	it('saves, lists, updates and deletes a private course', async () => {
		const res = await save('111', { course: course(), visibility: 'private', params: { mode: 'start-finish' } });
		expect(res.status).toBe(201);
		const { route } = (await res.json()) as { route: { id: string; visibility: string; course: CourseJson; params: unknown } };
		expect(route.visibility).toBe('private');
		expect(route.course.id).toBe(route.id);
		expect(route.params).toEqual({ mode: 'start-finish' });

		const list = (await (await call('/api/me/routes', await as('111'))).json()) as { routes: unknown[] };
		expect(list.routes).toHaveLength(1);
		const other = (await (await call('/api/me/routes', await as('222'))).json()) as { routes: unknown[] };
		expect(other.routes).toHaveLength(0);
		expect((await call(`/api/me/routes/${route.id}`, await as('222'))).status).toBe(404);

		const renamed = { ...course(), name: 'Renamed' };
		const put = await call(`/api/me/routes/${route.id}`, await as('111', { method: 'PUT', body: JSON.stringify({ course: renamed, visibility: 'link' }) }));
		expect(put.status).toBe(200);
		const updated = ((await put.json()) as { route: { visibility: string; course: CourseJson } }).route;
		expect(updated.visibility).toBe('link');
		expect(updated.course.name).toBe('Renamed');

		expect((await call(`/api/me/routes/${route.id}`, await as('222', { method: 'DELETE' }))).status).toBe(404);
		expect((await call(`/api/me/routes/${route.id}`, await as('111', { method: 'DELETE' }))).status).toBe(200);
		const after = await env.DB!.prepare('SELECT COUNT(*) AS n FROM user_routes').first<{ n: number }>();
		expect(after?.n).toBe(0);
	});

	it('refuses an invalid course and stores nothing', async () => {
		const res = await save('111', { course: { ...course(), polygons: [] } });
		expect(res.status).toBe(400);
		const n = await env.DB!.prepare('SELECT COUNT(*) AS n FROM user_routes').first<{ n: number }>();
		expect(n?.n).toBe(0);
		expect((await save('111', { course: course(), visibility: 'submitted' })).status).toBe(400);
		expect((await call('/api/me/routes', await as('111', { method: 'POST', body: 'not json' }))).status).toBe(400);
	});
});

describe('/api/routes/{id}', () => {
	it('serves link courses to anyone with CORS *, and hides private ones', async () => {
		const linked = ((await (await save('111', { course: course(), visibility: 'link' })).json()) as { route: { id: string } }).route.id;
		const priv = ((await (await save('111', { course: course() })).json()) as { route: { id: string } }).route.id;

		const json = await call(`/api/routes/${linked}`);
		expect(json.status).toBe(200);
		expect(json.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(json.headers.get('Access-Control-Allow-Credentials')).toBeNull();
		const body = (await json.json()) as CourseJson;
		expect(validateCourse(body)).toMatchObject({ ok: true, warnings: [] });

		const kml = await call(`/api/routes/${linked}.kml`);
		expect(kml.headers.get('Content-Type')).toContain('kml');
		expect(await kml.text()).toContain('<Placemark>');
		const gpx = await call(`/api/routes/${linked}.gpx`);
		expect(gpx.headers.get('Content-Type')).toContain('gpx');

		expect((await call(`/api/routes/${priv}`)).status).toBe(404);
		expect((await call(`/api/routes/${priv}.kml`, await as('222'))).status).toBe(404);
		expect((await call(`/api/routes/${priv}`, await as('111'))).status).toBe(200);
		expect((await call('/api/routes/r-nope')).status).toBe(404);
	});
});

describe('listing a course for everyone (visibility "public")', () => {
	it('saves and switches a course to public, and refuses unknown settings', async () => {
		const res = await save('111', { course: course(), visibility: 'public' });
		expect(res.status).toBe(201);
		const id = ((await res.json()) as { route: { id: string; visibility: string } }).route;
		expect(id.visibility).toBe('public');
		const other = await saveId('111', { course: course() });
		const put = await call(`/api/me/routes/${other}`, await as('111', { method: 'PUT', body: JSON.stringify({ visibility: 'public' }) }));
		expect(((await put.json()) as { route: { visibility: string } }).route.visibility).toBe('public');
		expect((await save('111', { course: course(), visibility: 'everyone' })).status).toBe(400);
	});

	it('GET /api/routes lists public courses only, for anyone, without who made them', async () => {
		const pub = await saveId('111', { course: { ...course(), name: 'Listed lake' }, visibility: 'public' });
		await saveId('111', { course: { ...course(), name: 'Link only' }, visibility: 'link' });
		await saveId('222', { course: { ...course(), name: 'Private one' } });
		const res = await call('/api/routes');
		expect(res.status).toBe(200);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
		const body = (await res.json()) as { courses: Array<Record<string, unknown>> };
		expect(body.courses.map((c) => c.name)).toEqual(['Listed lake']);
		const c = body.courses[0]!;
		expect(c).toMatchObject({ id: pub, name: 'Listed lake', status: 'built', built: true, visibility: 'public' });
		for (const k of ['center_lat', 'center_lon', 'distance_m', 'country']) expect(c).toHaveProperty(k);
		expect(JSON.stringify(body)).not.toContain('111');
		expect(c).not.toHaveProperty('polygons');
	});

	it('a public course is served and timed like a link course', async () => {
		const id = await saveId('111', { course: course(), visibility: 'public' });
		expect((await call(`/api/routes/${id}`)).status).toBe(200);
		expect(await loadBuiltCourseForTiming(env, id, '222')).toHaveProperty('course');
	});

	it('a submitted course is no longer listed (its library copy takes over)', async () => {
		mockGitHubPr('open');
		const id = await saveId('111', { course: course(), visibility: 'public' });
		expect((await call(`/api/me/routes/${id}/submit`, await as('111', { method: 'POST' }), withGitHub())).status).toBe(200);
		const body = (await (await call('/api/routes')).json()) as { courses: unknown[] };
		expect(body.courses).toEqual([]);
	});
});

describe('CrewNerd sync', () => {
	it('adds the rower\'s built courses to the liked-courses KML', async () => {
		await save('111', { course: course() });
		await save('222', { course: { ...course(), name: 'Someone else' } });
		const res = await call('/api/courses/kml/liked', await as('111'));
		expect(res.status).toBe(200);
		const kml = await res.text();
		expect(kml).toContain('Charles - BU Bridge to Weeks');
		expect(kml).not.toContain('Someone else');
		expect(kml).toContain('<name>Start</name>');
		expect(kml).toContain('<name>Finish</name>');
	});
});

describe('submitting to the library', () => {
	function mockGitHub() {
		const puts: Array<{ url: string; content: string }> = [];
		const prs: Array<{ title: string }> = [];
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? 'GET';
			if (url.includes('/contents/courses/index.json')) return Response.json({ content: btoa(JSON.stringify([{ id: '300' }])), encoding: 'base64', sha: 's' });
			if (url.includes('/git/ref/heads/main')) return Response.json({ object: { sha: 'abc' } });
			if (url.endsWith('/git/refs') && method === 'POST') return Response.json({}, { status: 201 });
			if (url.includes('/contents/') && method === 'PUT') {
				puts.push({ url, content: atob((JSON.parse(String(init?.body)) as { content: string }).content) });
				return Response.json({}, { status: 201 });
			}
			if (url.includes('/contents/courses/')) return new Response('not found', { status: 404 });
			if (url.endsWith('/pulls') && method === 'POST') {
				prs.push(JSON.parse(String(init?.body)) as { title: string });
				return Response.json({ html_url: 'https://github.com/rownative/courses/pull/999' });
			}
			return new Response('unexpected ' + url, { status: 500 });
		});
		return { puts, prs };
	}
	const withToken = () => ({ ...env, GITHUB_TOKEN: 'test-token' }) as Env;

	it('opens a PR with a valid course JSON and KML, then locks the course as submitted', async () => {
		const gh = mockGitHub();
		const id = ((await (await save('111', { course: course() })).json()) as { route: { id: string } }).route.id;
		const res = await call(`/api/me/routes/${id}/submit`, await as('111', { method: 'POST' }), withToken());
		expect(res.status).toBe(200);
		const body = (await res.json()) as { prUrl: string; route: { visibility: string; libraryId: string } };
		expect(body.prUrl).toBe('https://github.com/rownative/courses/pull/999');
		expect(body.route.visibility).toBe('submitted');
		expect(gh.prs[0].title).toContain('route builder');
		const jsonPut = gh.puts.find((p) => p.url.includes(`/contents/courses/${body.route.libraryId}.json`));
		expect(jsonPut).toBeDefined();
		const submitted = JSON.parse(jsonPut!.content) as CourseJson;
		expect(submitted.id).toBe(body.route.libraryId);
		expect(validateCourse(submitted)).toMatchObject({ ok: true, warnings: [] });
		expect(gh.puts.some((p) => p.url.includes('/contents/kml/') && p.content.includes('<Placemark>'))).toBe(true);

		// While the PR is open a submitted course stays public and can't be edited or resubmitted
		expect((await call(`/api/me/routes/${id}/submit`, await as('111', { method: 'POST' }), withToken())).status).toBe(409);
		expect((await call(`/api/routes/${id}`)).status).toBe(200);
	});

	it('accepts a JSON course on /api/courses/submit', async () => {
		mockGitHub();
		const res = await call('/api/courses/submit', await as('111', { method: 'POST', body: JSON.stringify(course()) }), withToken());
		expect(res.status).toBe(200);
		expect(((await res.json()) as { prUrl: string }).prUrl).toContain('/pull/999');
		const bad = await call('/api/courses/submit', await as('111', { method: 'POST', body: JSON.stringify({ ...course(), polygons: [] }) }), withToken());
		expect(bad.status).toBe(400);
	});
});

// ── Review points (rownative/courses#35, worker#11) ─────────────────────────────
async function saveId(athleteId: string, body: unknown): Promise<string> {
	return ((await (await save(athleteId, body)).json()) as { route: { id: string } }).route.id;
}

/** GitHub as the submit flow sees it, with the library PR in the given state. */
function mockGitHubPr(state: 'open' | 'closed' | 'merged') {
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const method = init?.method ?? 'GET';
		if (url.includes('/contents/courses/index.json')) return Response.json({ content: btoa(JSON.stringify([{ id: '300' }])), encoding: 'base64', sha: 's' });
		if (url.includes('/git/ref/heads/main')) return Response.json({ object: { sha: 'abc' } });
		if (url.endsWith('/git/refs') && method === 'POST') return Response.json({}, { status: 201 });
		if (url.includes('/contents/') && method === 'PUT') return Response.json({}, { status: 201 });
		if (url.includes('/contents/courses/')) return new Response('not found', { status: 404 });
		if (url.endsWith('/pulls') && method === 'POST') return Response.json({ html_url: 'https://github.com/rownative/courses/pull/999' });
		if (url.endsWith('/pulls/999')) return Response.json({ state: state === 'open' ? 'open' : 'closed', merged: state === 'merged' });
		return new Response('unexpected ' + url, { status: 500 });
	});
}
const withGitHub = () => ({ ...env, GITHUB_TOKEN: 'test-token' }) as Env;

async function submitted(state: 'open' | 'closed' | 'merged'): Promise<string> {
	mockGitHubPr(state);
	const id = await saveId('111', { course: course(), visibility: 'link' });
	expect((await call(`/api/me/routes/${id}/submit`, await as('111', { method: 'POST' }), withGitHub())).status).toBe(200);
	return id;
}

describe('a submitted course is not stuck (review point 1)', () => {
	it('comes back as a private course the rower can edit and resubmit when its PR is closed unmerged', async () => {
		const id = await submitted('closed');
		const got = await call(`/api/me/routes/${id}`, await as('111'), withGitHub());
		const route = ((await got.json()) as { route: { visibility: string; prUrl: string | null; libraryId: string | null } }).route;
		expect(route).toMatchObject({ visibility: 'private', prUrl: null, libraryId: null });
		const put = await call(`/api/me/routes/${id}`, await as('111', { method: 'PUT', body: JSON.stringify({ course: { ...course(), name: 'Fixed name' } }) }), withGitHub());
		expect(put.status).toBe(200);
		expect((await call(`/api/me/routes/${id}/submit`, await as('111', { method: 'POST' }), withGitHub())).status).toBe(200);
	});

	it('shows the unlocked state in the list too', async () => {
		const id = await submitted('closed');
		const list = (await (await call('/api/me/routes', await as('111'), withGitHub())).json()) as { routes: Array<{ id: string; visibility: string }> };
		expect(list.routes.find((r) => r.id === id)?.visibility).toBe('private');
	});

	it('stays submitted while the PR is open or once it is merged', async () => {
		for (const state of ['open', 'merged'] as const) {
			const id = await submitted(state);
			const route = ((await (await call(`/api/me/routes/${id}`, await as('111'), withGitHub())).json()) as { route: { visibility: string } }).route;
			expect(route.visibility).toBe('submitted');
			vi.restoreAllMocks();
		}
	});

	it('can always be deleted by its owner, which leaves the library PR alone', async () => {
		const id = await submitted('open');
		const del = await call(`/api/me/routes/${id}`, await as('111', { method: 'DELETE' }), withGitHub());
		expect(del.status).toBe(200);
		expect((await call(`/api/me/routes/${id}`, await as('111'))).status).toBe(404);
	});

	it('only POST submits: any other method on /submit is refused and changes nothing', async () => {
		const id = await saveId('111', { course: course() });
		for (const method of ['GET', 'PUT', 'DELETE']) {
			expect((await call(`/api/me/routes/${id}/submit`, await as('111', { method }))).status).toBe(405);
		}
		expect((await call(`/api/me/routes/${id}`, await as('111'))).status).toBe(200);
	});
});

describe('choosing which built courses go to CrewNerd (review point 7)', () => {
	it('leaves out a course the rower switched off', async () => {
		const keep = await saveId('111', { course: course() });
		const drop = await saveId('111', { course: { ...course(), name: 'Not for CrewNerd' } });
		const put = await call(`/api/me/routes/${drop}`, await as('111', { method: 'PUT', body: JSON.stringify({ inCrewnerd: false }) }));
		expect(((await put.json()) as { route: { inCrewnerd: boolean } }).route.inCrewnerd).toBe(false);
		const kml = await (await call('/api/courses/kml/liked', await as('111'))).text();
		expect(kml).toContain('Charles - BU Bridge to Weeks');
		expect(kml).not.toContain('Not for CrewNerd');
		void keep;
	});

	it('does not add a submitted course twice when the rower also likes its library copy', async () => {
		const id = await submitted('merged');
		vi.restoreAllMocks();
		const route = ((await (await call(`/api/me/routes/${id}`, await as('111'))).json()) as { route: { libraryId: string } }).route;
		const folders = await builtRouteKmlFolders(env, '111', new Set([route.libraryId]));
		expect(folders).toEqual([]);
		expect(await builtRouteKmlFolders(env, '111', new Set())).toHaveLength(1);
	});

	it('refuses a non-boolean choice', async () => {
		const id = await saveId('111', { course: course() });
		const put = await call(`/api/me/routes/${id}`, await as('111', { method: 'PUT', body: JSON.stringify({ inCrewnerd: 'no' }) }));
		expect(put.status).toBe(400);
	});
});

describe('timing built courses (review point 2)', () => {
	it('lets the owner time a private course, and nobody else', async () => {
		const id = await saveId('111', { course: course() });
		expect('course' in (await loadBuiltCourseForTiming(env, id, '111'))).toBe(true);
		expect(await loadBuiltCourseForTiming(env, id, '222')).toMatchObject({ status: 404 });
		expect(await loadBuiltCourseForTiming(env, 'r-nosuchcourse', '111')).toMatchObject({ status: 404 });
	});

	it('lets any signed-in rower with the id time a link or submitted course', async () => {
		const id = await saveId('111', { course: course(), visibility: 'link' });
		const res = await loadBuiltCourseForTiming(env, id, '222');
		expect('course' in res && res.course.polygons.length).toBe(course().polygons.length);
	});

	it('accepts r- ids on calculate-time and course-times (sign-in still required)', async () => {
		const id = await saveId('111', { course: course() });
		expect((await call(`/api/courses/${id}/calculate-time`, { method: 'POST', body: '{}' })).status).toBe(401);
		expect((await call(`/api/courses/${id}/course-times`, { method: 'POST', body: '{}' })).status).toBe(401);
	});

	it('saves a time on a built course for a rower who may time it, and refuses others', async () => {
		const id = await saveId('111', { course: course() });
		const body = JSON.stringify({ activityId: 'i1', timeS: 200, distanceM: 817, workoutDate: '2026-12-30' });
		expect((await call(`/api/courses/${id}/course-times`, await as('111', { method: 'POST', body }))).status).toBe(200);
		expect((await call(`/api/courses/${id}/course-times`, await as('222', { method: 'POST', body }))).status).toBe(404);
	});

	it('names built courses on My times, and says when a time predates a change or the course is gone', async () => {
		const id = await saveId('111', { course: course() });
		const body = JSON.stringify({ activityId: 'i1', timeS: 200, distanceM: 817 });
		await call(`/api/courses/${id}/course-times`, await as('111', { method: 'POST', body }));
		type Times = { courseTimes: Array<{ course_id: string; courseName?: string; courseChanged?: boolean; courseDeleted?: boolean }> };
		let times = (await (await call('/api/me/course-times', await as('111'))).json()) as Times;
		expect(times.courseTimes[0]).toMatchObject({ course_id: id, courseName: 'Charles - BU Bridge to Weeks', courseChanged: false });

		// Renaming keeps the gates: still the same course. Moving a gate changes it.
		await new Promise((r) => setTimeout(r, 5));
		await call(`/api/me/routes/${id}`, await as('111', { method: 'PUT', body: JSON.stringify({ course: { ...course(), name: 'Renamed' } }) }));
		times = (await (await call('/api/me/course-times', await as('111'))).json()) as Times;
		expect(times.courseTimes[0]).toMatchObject({ courseName: 'Renamed', courseChanged: false });
		const moved = course();
		moved.polygons[1].points = moved.polygons[1].points.map((p) => ({ lat: p.lat + 0.00005, lon: p.lon }));
		await call(`/api/me/routes/${id}`, await as('111', { method: 'PUT', body: JSON.stringify({ course: moved }) }));
		times = (await (await call('/api/me/course-times', await as('111'))).json()) as Times;
		expect(times.courseTimes[0]).toMatchObject({ courseChanged: true });

		await call(`/api/me/routes/${id}`, await as('111', { method: 'DELETE' }));
		times = (await (await call('/api/me/course-times', await as('111'))).json()) as Times;
		expect(times.courseTimes[0]).toMatchObject({ course_id: id, courseDeleted: true });
	});

	it('keeps times readable under the built course after it is submitted and merged into the library', async () => {
		const id = await saveId('111', { course: course(), visibility: 'link' });
		const body = JSON.stringify({ activityId: 'i2', timeS: 210, distanceM: 817 });
		expect((await call(`/api/courses/${id}/course-times`, await as('111', { method: 'POST', body }))).status).toBeLessThan(300);
		mockGitHubPr('merged');
		expect((await call(`/api/me/routes/${id}/submit`, await as('111', { method: 'POST' }), withGitHub())).status).toBe(200);
		// The times stay on the r- id (they are not moved to the library id), named and unchanged.
		const times = (await (await call('/api/me/course-times', await as('111'))).json()) as { courseTimes: Array<Record<string, unknown>> };
		expect(times.courseTimes).toHaveLength(1);
		expect(times.courseTimes[0]).toMatchObject({ course_id: id, courseName: 'Charles - BU Bridge to Weeks', courseChanged: false });
		expect(times.courseTimes[0]).not.toHaveProperty('courseDeleted');
	});
});
