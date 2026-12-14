import { defineConfig } from "vitest/config";

// Local config so this service's tests do not pick up the repo-root Vitest setup.
export default defineConfig({ test: { include: ["*.test.ts"] } });
