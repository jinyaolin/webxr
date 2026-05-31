import { defineConfig } from "vitest/config";

/**
 * Browser-mode test project — the CI gate for the T3 "WebXR session" layer of the
 * test pyramid (spec §5.2). It runs the `web/` immersive-session glue in a real
 * headless Chromium (Playwright provider) with IWER injecting a Quest 3, so the
 * `enterXRAsync` lifecycle that `NullEngine` can't exercise is finally covered by
 * an automated check instead of only manual Preview/Chrome MCP smoke.
 *
 * Deliberately separate from the root `vitest.config.ts`: that one owns the
 * headless node suite and the coverage thresholds, and `web/` is intentionally
 * outside both (the untestable-seam boundary). Keeping them as two invocations
 * means the browser layer never entangles the node coverage gate.
 *
 * Headless Chromium renders WebGL through SwiftShader, which modern Chromium
 * refuses to expose without `--enable-unsafe-swiftshader`; without that flag
 * Babylon's `Engine` construction fails with "WebGL not supported".
 */
export default defineConfig({
  test: {
    globals: true,
    include: ["web/**/*.browser.test.ts"],
    browser: {
      enabled: true,
      provider: "playwright",
      name: "chromium",
      headless: true,
      screenshotFailures: false,
      providerOptions: {
        launch: {
          args: ["--enable-unsafe-swiftshader"],
        },
      },
    },
  },
});
