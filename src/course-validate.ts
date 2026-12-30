/**
 * Port of rownative/courses scripts/validate_course.py (validate_course + course_warnings).
 * The route builder saves only courses that pass this with no warnings, so a downloaded or
 * submitted file always passes the library's own PR check.
 */

export interface LatLon {
	lat: number;
	lon: number;
}

export interface CourseJsonPolygon {
	name: string;
	order: number;
	points: LatLon[];
}

export interface CourseJson {
	id: string;
	name: string;
	country: string;
	center_lat: number;
	center_lon: number;
	distance_m: number;
	notes?: string;
	status: string;
	submitted_by?: string;
	polygons: CourseJsonPolygon[];
	path?: LatLon[];
}

const EARTH_RADIUS = 6_371_000;
export const MIN_COURSE_LENGTH_M = 100;
export const MAX_COURSE_LENGTH_M = 25_000;
const MAX_CONSECUTIVE_GAP_M = 25_000;
const PATH_GATE_TOLERANCE_M = 250;
const MIN_PATH_POINTS = 2;
const POLYGON_EXTENT_WARN_M = 500;
const PATH_LIKE_MIN_VERTICES = 12;
const PATH_LIKE_MIN_EXTENT_M = 1000;
const DISTANCE_MISMATCH_WARN_FRACTION = 0.1;
const DISTANCE_MISMATCH_WARN_MIN_M = 50;

const rad = (d: number) => (d * Math.PI) / 180;

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
	const p1 = rad(lat1);
	const p2 = rad(lat2);
	const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
	return EARTH_RADIUS * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const dist = (a: LatLon, b: LatLon) => haversineM(a.lat, a.lon, b.lat, b.lon);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function stripDuplicateClosingVertex(points: LatLon[]): LatLon[] {
	const out: LatLon[] = [];
	for (const p of points) {
		const last = out[out.length - 1];
		if (last && last.lat === p.lat && last.lon === p.lon) continue;
		out.push(p);
	}
	if (out.length >= 4 && out[0].lat === out[out.length - 1].lat && out[0].lon === out[out.length - 1].lon) out.pop();
	return out;
}

export function polygonCentroid(points: LatLon[]): LatLon {
	let la = 0;
	let lo = 0;
	for (const p of points) {
		la += p.lat;
		lo += p.lon;
	}
	return { lat: la / points.length, lon: lo / points.length };
}

function polygonExtentM(points: LatLon[]): number {
	const pts = stripDuplicateClosingVertex(points);
	let m = 0;
	for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) m = Math.max(m, dist(pts[i], pts[j]));
	return m;
}

function pointToSegmentM(lat: number, lon: number, a: LatLon, b: LatLon): number {
	const k = (Math.PI / 180) * EARTH_RADIUS;
	const c = Math.cos(rad(lat));
	const ax = (a.lon - lon) * k * c;
	const ay = (a.lat - lat) * k;
	const bx = (b.lon - lon) * k * c;
	const by = (b.lat - lat) * k;
	const dx = bx - ax;
	const dy = by - ay;
	if (dx === 0 && dy === 0) return Math.hypot(ax, ay);
	const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
	return Math.hypot(ax + t * dx, ay + t * dy);
}

export function pathMinDistanceM(path: LatLon[], lat: number, lon: number): number {
	if (path.length === 1) return haversineM(lat, lon, path[0].lat, path[0].lon);
	let m = Infinity;
	for (let i = 0; i < path.length - 1; i++) m = Math.min(m, pointToSegmentM(lat, lon, path[i], path[i + 1]));
	return m;
}

export function pathLengthM(path: LatLon[]): number {
	let t = 0;
	for (let i = 1; i < path.length; i++) t += dist(path[i - 1], path[i]);
	return t;
}

function polygonAreaSigned(points: LatLon[]): number {
	const n = points.length;
	if (n < 3) return 0;
	let t = 0;
	for (let i = 0; i < n; i++) {
		const j = (i + 1) % n;
		t += points[i].lon * points[j].lat - points[j].lon * points[i].lat;
	}
	return t / 2;
}

function segmentsIntersect(a1: LatLon, a2: LatLon, b1: LatLon, b2: LatLon): boolean {
	const cross = (o: LatLon, a: LatLon, b: LatLon) => (a.lon - o.lon) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lon - o.lon);
	const onSeg = (p: LatLon, q: LatLon, r: LatLon) =>
		Math.min(q.lat, r.lat) <= p.lat && p.lat <= Math.max(q.lat, r.lat) && Math.min(q.lon, r.lon) <= p.lon && p.lon <= Math.max(q.lon, r.lon);
	const o1 = cross(a1, a2, b1);
	const o2 = cross(a1, a2, b2);
	const o3 = cross(b1, b2, a1);
	const o4 = cross(b1, b2, a2);
	if (o1 * o2 < 0 && o3 * o4 < 0) return true;
	if (o1 === 0 && onSeg(b1, a1, a2)) return true;
	if (o2 === 0 && onSeg(b2, a1, a2)) return true;
	if (o3 === 0 && onSeg(a1, b1, b2)) return true;
	if (o4 === 0 && onSeg(a2, b1, b2)) return true;
	return false;
}

function polygonSelfIntersects(points: LatLon[]): boolean {
	const n = points.length;
	if (n < 4) return false;
	for (let i = 0; i < n; i++) {
		for (let k = i + 1; k < n; k++) {
			const j = (i + 1) % n;
			const l = (k + 1) % n;
			if (i === k || i === l || j === k || j === l) continue;
			if (segmentsIntersect(points[i], points[j], points[k], points[l])) return true;
		}
	}
	return false;
}

function pointInPolygon(pt: LatLon, points: LatLon[]): boolean {
	let inside = false;
	for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
		const xi = points[i].lon;
		const yi = points[i].lat;
		const xj = points[j].lon;
		const yj = points[j].lat;
		if (yi > pt.lat !== yj > pt.lat && pt.lon < ((xj - xi) * (pt.lat - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

function bboxesOverlap(a: LatLon[], b: LatLon[]): boolean {
	const box = (pts: LatLon[]) => [
		Math.min(...pts.map((p) => p.lat)),
		Math.max(...pts.map((p) => p.lat)),
		Math.min(...pts.map((p) => p.lon)),
		Math.max(...pts.map((p) => p.lon)),
	];
	const A = box(a);
	const B = box(b);
	return !(A[1] < B[0] || B[1] < A[0] || A[3] < B[2] || B[3] < A[2]);
}

function polygonsOverlap(a: LatLon[], b: LatLon[]): boolean {
	if (!bboxesOverlap(a, b)) return false;
	if (a.some((p) => pointInPolygon(p, b)) || b.some((p) => pointInPolygon(p, a))) return true;
	for (let i = 0; i < a.length; i++) {
		for (let j = 0; j < b.length; j++) {
			if (segmentsIntersect(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
		}
	}
	return false;
}

export function polygonChainLengthM(polygons: CourseJsonPolygon[]): number {
	const cs = polygons.map((p) => polygonCentroid(stripDuplicateClosingVertex(p.points)));
	let t = 0;
	for (let i = 1; i < cs.length; i++) t += dist(cs[i - 1], cs[i]);
	return t;
}

function validatePath(path: unknown, polygons: CourseJsonPolygon[]): string | null {
	if (!Array.isArray(path)) return 'path must be an array of {lat, lon} points';
	if (path.length < MIN_PATH_POINTS) return `path: at least ${MIN_PATH_POINTS} points required`;
	for (let j = 0; j < path.length; j++) {
		const p = path[j] as Record<string, unknown> | null;
		if (!p || typeof p !== 'object' || !('lat' in p) || !('lon' in p)) return `path point ${j}: lat and lon required`;
		if (!isNum(p.lat) || !isNum(p.lon)) return `path point ${j}: lat/lon must be numbers`;
		if (p.lat < -90 || p.lat > 90 || p.lon < -180 || p.lon > 180) return `path point ${j}: lat/lon out of range`;
	}
	const pts = path as LatLon[];
	for (let j = 0; j < pts.length - 1; j++) {
		const d = dist(pts[j], pts[j + 1]);
		if (d > MAX_CONSECUTIVE_GAP_M) return `path: gap ${d.toFixed(0)}m > ${MAX_CONSECUTIVE_GAP_M}m between points ${j} and ${j + 1}`;
	}
	for (let i = 0; i < polygons.length; i++) {
		const g = stripDuplicateClosingVertex(polygons[i].points);
		const c = polygonCentroid(g);
		const tol = Math.max(PATH_GATE_TOLERANCE_M, polygonExtentM(g));
		const d = pathMinDistanceM(pts, c.lat, c.lon);
		if (d > tol) return `path passes ${d.toFixed(0)}m from polygon ${i} (${polygons[i].name}); must be within ${tol.toFixed(0)}m`;
	}
	return null;
}

export function courseWarnings(data: CourseJson): string[] {
	const warnings: string[] = [];
	const polygons = [...(data.polygons ?? [])].sort((a, b) => (a.order || 0) - (b.order || 0));
	polygons.forEach((poly, i) => {
		const pts = stripDuplicateClosingVertex(poly.points);
		const extent = polygonExtentM(pts);
		if (pts.length >= PATH_LIKE_MIN_VERTICES && extent >= PATH_LIKE_MIN_EXTENT_M) {
			warnings.push(`polygon ${i} (${poly.name}) looks like a traced route (${pts.length} vertices, ${extent.toFixed(0)}m across); store it in \`path\` instead`);
		} else if (extent > POLYGON_EXTENT_WARN_M) {
			warnings.push(`polygon ${i} (${poly.name}) is ${extent.toFixed(0)}m across (> ${POLYGON_EXTENT_WARN_M}m); check for a stray vertex`);
		}
	});
	const orders = polygons.map((p) => p.order);
	if (polygons.length && orders.some((o, i) => o !== i)) warnings.push(`polygon orders are [${orders.join(', ')}]; expected 0..${polygons.length - 1}`);
	if (polygons.length >= 2 && isNum(data.distance_m)) {
		const chain = polygonChainLengthM(polygons);
		const diff = Math.abs(data.distance_m - chain);
		if (chain > 0 && diff > DISTANCE_MISMATCH_WARN_MIN_M && diff / chain > DISTANCE_MISMATCH_WARN_FRACTION) {
			warnings.push(`distance_m is ${data.distance_m.toFixed(0)} but the polygon chain measures ${chain.toFixed(0)}m`);
		}
	}
	return warnings;
}

export interface ValidationResult {
	ok: boolean;
	error: string | null;
	warnings: string[];
}

export function validateCourse(input: unknown): ValidationResult {
	const fail = (error: string): ValidationResult => ({ ok: false, error, warnings: [] });
	if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('Top-level JSON must be an object');
	const data = input as Record<string, unknown>;
	for (const key of ['id', 'name', 'country', 'center_lat', 'center_lon', 'distance_m', 'status', 'polygons']) {
		if (!(key in data)) return fail(`Missing required field: ${key}`);
	}
	if (data.status !== 'provisional' && data.status !== 'established') return fail(`Invalid status: ${String(data.status)}`);
	if (!Array.isArray(data.polygons)) return fail('polygons must be an array');
	if (data.polygons.length < 2) return fail('At least two polygons required');
	const polygons = [...(data.polygons as CourseJsonPolygon[])].sort((a, b) => (a?.order || 0) - (b?.order || 0));
	for (let i = 0; i < polygons.length; i++) {
		const poly = polygons[i];
		if (!poly || typeof poly !== 'object' || !('name' in poly) || !('order' in poly) || !('points' in poly)) return fail(`Polygon ${i}: missing name, order, or points`);
		if (!Array.isArray(poly.points)) return fail(`Polygon ${i} (${poly.name}): points must be array`);
		if (poly.points.length < 3) return fail(`Polygon ${i} (${poly.name}): at least 3 points required`);
		for (let j = 0; j < poly.points.length; j++) {
			const p = poly.points[j] as unknown as Record<string, unknown> | null;
			if (!p || !('lat' in p) || !('lon' in p)) return fail(`Polygon ${i} (${poly.name}) point ${j}: lat and lon required`);
			if (!isNum(p.lat) || !isNum(p.lon)) return fail(`Polygon ${i} (${poly.name}) point ${j}: lat/lon must be numbers`);
		}
		const geo = stripDuplicateClosingVertex(poly.points);
		if (geo.length < 3) return fail(`Polygon ${i} (${poly.name}): at least 3 distinct vertices required`);
		if (Math.abs(polygonAreaSigned(geo)) < 1e-12) return fail(`Polygon ${i} (${poly.name}): zero area (degenerate)`);
		if (polygonSelfIntersects(geo)) return fail(`Polygon ${i} (${poly.name}): self-intersecting edges`);
	}
	const cs = polygons.map((p) => polygonCentroid(stripDuplicateClosingVertex(p.points)));
	let total = 0;
	for (let i = 1; i < cs.length; i++) {
		const d = dist(cs[i - 1], cs[i]);
		if (d > MAX_CONSECUTIVE_GAP_M) return fail(`Consecutive polygon gap ${d.toFixed(0)}m > ${MAX_CONSECUTIVE_GAP_M}m (between polygon ${i - 1} and ${i})`);
		total += d;
	}
	if (total < MIN_COURSE_LENGTH_M) return fail(`Course length ${total.toFixed(0)}m < ${MIN_COURSE_LENGTH_M}m`);
	if (total > MAX_COURSE_LENGTH_M) return fail(`Course length ${total.toFixed(0)}m > ${MAX_COURSE_LENGTH_M}m`);
	for (let i = 0; i < polygons.length; i++) {
		for (let j = i + 1; j < polygons.length; j++) {
			if (polygonsOverlap(stripDuplicateClosingVertex(polygons[i].points), stripDuplicateClosingVertex(polygons[j].points))) {
				return fail(`Polygons ${i} (${polygons[i].name}) and ${j} (${polygons[j].name}) overlap`);
			}
		}
	}
	if (data.path !== undefined && data.path !== null) {
		const err = validatePath(data.path, polygons);
		if (err) return fail(err);
	}
	return { ok: true, error: null, warnings: courseWarnings(data as unknown as CourseJson) };
}
