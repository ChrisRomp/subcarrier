import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:8080",
    trace: "on-first-retry",
  },
  webServer: {
    command: "npm run start",
    env: { HOST: "127.0.0.1" },
    url: "http://127.0.0.1:8080/api/health",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
