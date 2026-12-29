// @ts-nocheck - this Node-only test is executed by Vitest outside the browser bundle.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const widgetDir = resolve(here, "..");
const helper = resolve(here, "helpers/browser-regression.mjs");

describe("real-browser widget capture regressions", () => {
  it("verifies privacy, unsupported content, clipping, picker normalization, partial captures and release archive continuity in Chromium", () => {
    const result = spawnSync(process.execPath, [helper], {
      cwd: widgetDir,
      encoding: "utf8",
      env: process.env,
      timeout: 120_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        "Browser regression harness failed with exit code " + result.status + "\n" +
        (result.stdout || "") + "\n" + (result.stderr || ""),
      );
    }
    if (/SKIP:/.test(result.stdout || "")) {
      console.warn(result.stdout?.trim());
    } else {
      expect(result.stdout).toContain("Real-browser regressions passed");
    }
  }, 120_000);
});
