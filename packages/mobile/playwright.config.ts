import { defineConfig } from "@playwright/test";

const simulator = !!process.env.UNIMUX_SIMULATOR_APP;
export default defineConfig({
  testDir: "./test",
  testMatch: simulator ? "**/simulator.ts" : "**/*.spec.ts",
  globalSetup: "./test/setup.ts",
  timeout: simulator ? 240_000 : 45_000,
  webServer: simulator ? undefined : { command: "pnpm dev", url: "http://127.0.0.1:1421", reuseExistingServer: !process.env.CI },
  use: {
    baseURL: "http://127.0.0.1:1421",
    browserName: "webkit",
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    trace: "retain-on-failure",
  },
});
