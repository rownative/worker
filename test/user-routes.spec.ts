import { env, applyD1Migrations, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { checkBuiltCourse, normaliseBuiltCourse, newRouteId, BUILDER_SUBMITTED_BY } from '../src/user-routes';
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

		// Submitted courses stay public and can no longer be deleted or resubmitted
		expect((await call(`/api/me/routes/${id}`, await as('111', { method: 'DELETE' }))).status).toBe(409);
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
