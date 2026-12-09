// Copyright (c) 2026 Graziano Labs Corp. All rights reserved.

import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.test.ts", "test/**/*.test.ts"],
		testTimeout: 20_000,
	},
});
