import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

const testMigrations = await readD1Migrations('./migrations');

export default defineWorkersConfig({
	test: {
		coverage: {
			provider: 'istanbul',
			reporter: ['text', 'html'],
			include: ['src/**/*.ts'],
			exclude: ['src/env.d.ts', '**/index.ts'],
			thresholds: {
				lines: 40,
				'src/kml-to-course.ts': { lines: 75 },
				'src/course-time.ts': { lines: 75 },
				'src/content-filter.ts': { lines: 75 },
				'src/handicap.ts': { lines: 95 },
				// Route builder (rownative/courses#34)
				'src/user-routes.ts': { lines: 85 },
				'src/course-validate.ts': { lines: 85 },
				'src/course-export.ts': { lines: 90 },
				// Timing built courses (rownative/courses#35 review)
				'src/course-timing.ts': { lines: 85 },
			},
		},
		poolOptions: {
			workers: {
				wrangler: { configPath: './wrangler.jsonc' },
				miniflare: {
					bindings: {
						TEST_MIGRATIONS: testMigrations,
						GITHUB_REPO: 'rownative/courses',
						INTERVALS_CLIENT_ID: 'test-client-id',
						INTERVALS_CLIENT_SECRET: 'test-client-secret',
						TOKEN_ENCRYPTION_KEY: 'test-encryption-key-32-chars!!xx',
					},
				},
			},
		},
	},
});
