-- Courses built on rownative.icu with the route builder (rownative/courses#34).
-- course_json is a full courses/SCHEMA.md course that passed validate_course rules.
-- visibility: private (owner only), link (anyone with the id), submitted (library PR opened).
CREATE TABLE IF NOT EXISTS user_routes (
	id TEXT PRIMARY KEY,
	athlete_id TEXT NOT NULL,
	visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'link', 'submitted')),
	course_json TEXT NOT NULL,
	params_json TEXT,
	pr_url TEXT,
	library_id TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_routes_athlete ON user_routes (athlete_id, updated_at);
