-- Courses built on rownative.icu with the route builder (rownative/courses#34).
-- course_json is a full courses/SCHEMA.md course that passed validate_course rules.
-- visibility: private (owner only), link (anyone with the id), public (anyone with the id,
--   and listed on the map and in search by GET /api/routes), submitted (library PR opened;
--   back to private if that PR is closed unmerged).
-- in_crewnerd: 1 when the course rides along in the rower's CrewNerd (liked-courses) file.
-- course_changed_at: when the gates last changed; course times saved before it were measured
--   on an earlier version of the course.
CREATE TABLE IF NOT EXISTS user_routes (
	id TEXT PRIMARY KEY,
	athlete_id TEXT NOT NULL,
	visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'link', 'public', 'submitted')),
	course_json TEXT NOT NULL,
	params_json TEXT,
	pr_url TEXT,
	library_id TEXT,
	in_crewnerd INTEGER NOT NULL DEFAULT 1,
	course_changed_at TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_routes_athlete ON user_routes (athlete_id, updated_at);
