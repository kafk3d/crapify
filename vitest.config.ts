import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['test/**/*.test.ts'],
		testTimeout: 180_000,
		// Each of these starts a test runner of its own several times over, and CI machines are small.
		maxConcurrency: 3
	}
});
