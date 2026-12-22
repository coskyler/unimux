import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test",
  globalSetup: "./test/setup.ts",
  timeout: 45_000,
  webServer: { command: "pnpm dev", url: "http://127.0.0.1:1421", reuseExistingServer: !process.env.CI },
  use: {
    baseURL: "http://127.0.0.1:1421",
    browserName: "webkit",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    trace: "retain-on-failure",
  },
});
