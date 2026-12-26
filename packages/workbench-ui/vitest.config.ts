import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "happy-dom",
    // The GenUI document embeds the raw stylesheet in its isolated frame.
    css: { include: [/loading-dots\.css\?raw$/] },
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test-setup.ts"],
    testTimeout: 15_000,
  },
});
