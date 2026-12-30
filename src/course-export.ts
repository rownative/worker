/**
 * Course JSON -> KML (the rownative/courses scripts/generate_kml.py layout) and GPX.
 */
import { polygonCentroid, stripDuplicateClosingVertex, type CourseJson, type LatLon } from './course-validate';

export function xmlEscape(s: string): string {
	return String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c] as string);
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function sortCcw(points: LatLon[]): LatLon[] {
	const c = polygonCentroid(points);
	return [...points].sort((a, b) => Math.atan2(a.lat - c.lat, a.lon - c.lon) - Math.atan2(b.lat - c.lat, b.lon - c.lon));
}

/** CrewNerd names (Start, WP1.., Finish), as the cached library KML uses. */
function crewnerdNames(names: string[]): string[] {
	if (names.length <= 2) return names;
	return names.map((_, i) => (i === 0 ? 'Start' : i === names.length - 1 ? 'Finish' : `WP${i}`));
}

/** The course's <Folder> element: gate Placemarks then the Path LineString. */
export function courseKmlFolder(course: CourseJson, opts: { crewnerd?: boolean } = {}): string {
	const polys = [...course.polygons].sort((a, b) => a.order - b.order);
	const names = opts.crewnerd ? crewnerdNames(polys.map((p) => p.name)) : polys.map((p) => p.name);
	const notes = (course.notes ?? '').trim();
	const desc = notes ? `rownative.icu\n${notes}` : `rownative.icu ${course.name}`;
	const marks = polys.map((p, i) => {
		const pts = sortCcw(stripDuplicateClosingVertex(p.points));
		const coords = [...pts, pts[0]].map((q) => `${q.lon},${q.lat},0`).join(' ');
		return `      <Placemark>
        <name>${xmlEscape(names[i])}</name>
        <description>${xmlEscape(p.name)}</description>
        <styleUrl>#default0</styleUrl>
        <Polygon>
          <tessellate>1</tessellate>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>${coords}</coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
      </Placemark>`;
	});
	if (course.path && course.path.length >= 2) {
		marks.push(`      <Placemark>
        <name>Path</name>
        <description>Traced course centreline (advisory; gates are authoritative)</description>
        <styleUrl>#path</styleUrl>
        <LineString>
          <tessellate>1</tessellate>
          <coordinates>${course.path.map((q) => `${q.lon},${q.lat},0`).join(' ')}</coordinates>
        </LineString>
      </Placemark>`);
	}
	return `<Folder id="${xmlEscape(course.id)}">
      <name>${xmlEscape(course.name)}</name>
      <open>1</open>
      <description>${xmlEscape(desc)}</description>
${marks.join('\n')}
    </Folder>`;
}

const KML_STYLES = `    <Style id="default">
      <IconStyle><scale>1.2</scale></IconStyle>
      <LineStyle><color>ff00ffff</color></LineStyle>
      <PolyStyle><color>ff7fffff</color></PolyStyle>
    </Style>
    <StyleMap id="default0">
      <Pair><key>normal</key><styleUrl>#default</styleUrl></Pair>
      <Pair><key>highlight</key><styleUrl>#hl</styleUrl></Pair>
    </StyleMap>
    <Style id="hl">
      <IconStyle><scale>1.2</scale></IconStyle>
      <LineStyle><color>ff00ffff</color></LineStyle>
      <PolyStyle><color>ff7fffff</color></PolyStyle>
    </Style>
    <Style id="path">
      <LineStyle><color>ff00ffff</color><width>3</width></LineStyle>
    </Style>`;

export function courseToKml(course: CourseJson, opts: { crewnerd?: boolean } = {}): string {
	return `<?xml version="1.0" ?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>courses</name>
    <open>1</open>
${KML_STYLES}
    ${courseKmlFolder(course, opts)}
  </Document>
</kml>
`;
}

/** GPX 1.1: the path as a track (watches follow it as a course), the gates as waypoints. */
export function courseToGpx(course: CourseJson): string {
	const polys = [...course.polygons].sort((a, b) => a.order - b.order);
	const wpts = polys.map((p) => {
		const c = polygonCentroid(stripDuplicateClosingVertex(p.points));
		return `  <wpt lat="${round6(c.lat)}" lon="${round6(c.lon)}"><name>${xmlEscape(p.name)}</name></wpt>`;
	});
	const line = course.path && course.path.length >= 2 ? course.path : polys.map((p) => polygonCentroid(stripDuplicateClosingVertex(p.points)));
	const trkpts = line.map((q) => `      <trkpt lat="${round6(q.lat)}" lon="${round6(q.lon)}"></trkpt>`);
	return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="rownative.icu route builder" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${xmlEscape(course.name)}</name><desc>${xmlEscape(course.notes ?? '')}</desc></metadata>
${wpts.join('\n')}
  <trk>
    <name>${xmlEscape(course.name)}</name>
    <type>rowing</type>
    <trkseg>
${trkpts.join('\n')}
    </trkseg>
  </trk>
</gpx>
`;
}
