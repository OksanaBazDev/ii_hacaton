import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  use: {
    baseURL: "http://127.0.0.1:17340",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
