import { describe, expect, it } from 'vitest';
import { courseWarnings, validateCourse, type CourseJson, type LatLon } from '../src/course-validate';
import fixture from './fixtures/built-course.json';

// The same rules as rownative/courses scripts/validate_course.py; messages match it so a
// rower sees the words the library PR check would print.
const course = () => structuredClone(fixture) as unknown as CourseJson;
const square = (lat: number, lon: number, d = 0.0002): LatLon[] => [
	{ lat, lon },
	{ lat, lon: lon + d },
	{ lat: lat + d, lon: lon + d },
	{ lat: lat + d, lon },
];

describe('validateCourse', () => {
	it('accepts the builder fixture with no warnings', () => {
		expect(validateCourse(course())).toEqual({ ok: true, error: null, warnings: [] });
	});

	it.each([
		['not an object', [], /Top-level/],
		['missing field', (() => { const c = course() as unknown as Record<string, unknown>; delete c.country; return c; })(), /Missing required field: country/],
		['bad status', { ...course(), status: 'active' }, /Invalid status/],
		['polygons not array', { ...course(), polygons: {} }, /must be an array/],
		['one polygon', { ...course(), polygons: course().polygons.slice(0, 1) }, /At least two/],
		['two points', { ...course(), polygons: [{ name: 'a', order: 0, points: square(1, 1).slice(0, 2) }, course().polygons[1]] }, /at least 3 points/],
		['string lat', { ...course(), polygons: [{ name: 'a', order: 0, points: [{ lat: '1', lon: 1 }, ...square(1, 1).slice(1)] }, course().polygons[1]] }, /must be numbers/],
		['degenerate', { ...course(), polygons: [{ name: 'a', order: 0, points: [{ lat: 1, lon: 1 }, { lat: 1, lon: 2 }, { lat: 1, lon: 3 }] }, course().polygons[1]] }, /zero area/],
		['bow-tie', { ...course(), polygons: [{ name: 'a', order: 0, points: [{ lat: 0, lon: 0 }, { lat: 0.002, lon: 0.001 }, { lat: 0, lon: 0.001 }, { lat: 0.001, lon: 0 }] }, course().polygons[1]] }, /self-intersecting/],
		['too short', { ...course(), polygons: [{ name: 'a', order: 0, points: square(42, -71) }, { name: 'b', order: 1, points: square(42.0005, -71) }], path: undefined }, /< 100m/],
		['huge gap', { ...course(), polygons: [{ name: 'a', order: 0, points: square(42, -71) }, { name: 'b', order: 1, points: square(43, -71) }], path: undefined }, /gap/],
		['overlap', { ...course(), polygons: [{ name: 'a', order: 0, points: square(42, -71, 0.002) }, { name: 'b', order: 1, points: square(42.001, -71, 0.002) }, { name: 'c', order: 2, points: square(42.01, -71) }], path: undefined }, /overlap/],
	])('refuses %s', (_label, input, message) => {
		const res = validateCourse(input);
		expect(res.ok).toBe(false);
		expect(res.error).toMatch(message);
	});

	it('refuses a path that misses a gate', () => {
		const c = course();
		c.path = c.path!.map((p) => ({ lat: p.lat + 0.05, lon: p.lon }));
		expect(validateCourse(c).error).toMatch(/path/i);
	});
});

describe('courseWarnings', () => {
	it('flags a wrong distance, odd orders and a stray vertex', () => {
		const c = course();
		c.distance_m = 5000;
		c.polygons[1].order = 7;
		c.polygons[0].points[1] = { lat: c.polygons[0].points[1].lat + 0.01, lon: c.polygons[0].points[1].lon };
		const w = courseWarnings(c);
		expect(w.some((s) => /distance_m is 5000/.test(s))).toBe(true);
		expect(w.some((s) => /polygon orders/.test(s))).toBe(true);
		expect(w.some((s) => /across/.test(s))).toBe(true);
	});
});
