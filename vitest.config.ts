import { defineConfig } from "vitest/config";
import path from "path";

const runDialerPostgres =
  process.env.CRM_DIALER_POSTGRES_RUNNER === "1";

export default defineConfig({
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/tests/setup.ts"],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    exclude: runDialerPostgres
      ? []
      : [
          "src/tests/integration/crm-dialer-*.postgres.test.ts",
        ],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
