// @ts-nocheck - this Node-only test is executed by Vitest outside the browser bundle.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-ignore - the build script is plain ESM without type declarations
import { buildWidget } from "../scripts/build.mjs";

let temp: string | null = null;

beforeEach(() => {
  for (const name of ["VERCEL_ENV", "PINFORTH_WIDGET_RELEASE_BASELINE", "PINFORTH_WIDGET_ARCHIVE_DIR"]) vi.stubEnv(name, "");
});

afterEach(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = null;
  vi.unstubAllEnvs();
});

describe("widget release archive continuity", () => {
  it("archives a prepared release and retains both consecutive rolling cores and capture assets", async () => {
    temp = mkdtempSync(join(tmpdir(), "pinforth-widget-archive-"));
    const archiveDir = join(temp, "releases");
    const publicDir = join(temp, "public", "widget");
    const distDir = join(temp, "dist");
    mkdirSync(archiveDir, { recursive: true });
    const firstCapture = join(temp, "capture-one.js");
    const secondCapture = join(temp, "capture-two.js");
    writeFileSync(firstCapture, 'window.__pinforthCaptureMarker = "first-release";\n');
    writeFileSync(secondCapture, 'window.__pinforthCaptureMarker = "second-release";\n');
    const options = {
      apiUrl: "https://api.example.test",
      archive: true,
      archiveDir,
      publicDir,
      distDir,
    };
    await expect(buildWidget({ ...options, production: true })).rejects.toThrow("requires PINFORTH_WIDGET_RELEASE_BASELINE");

    const first = await buildWidget({ ...options, captureEntry: firstCapture });
    const historicalArchive = join(temp, "historical-releases");
    cpSync(archiveDir, historicalArchive, { recursive: true });
    expect(first.archived).toBe(true);
    const firstCoreBytes = readFileSync(join(publicDir, "v1.js"));
    const firstCaptureName = /v1-capture-sha256-[a-f0-9]{64}\.js/.exec(firstCoreBytes.toString("utf8"))?.[0];
    expect(firstCaptureName).toBeTruthy();
    const firstCoreName = first.entries[0].path.split("/").pop();
    expect(firstCoreName).toMatch(/^v1-sha256-[a-f0-9]{64}\.js$/);
    expect(existsSync(join(publicDir, "releases", firstCaptureName!))).toBe(true);

    const second = await buildWidget({ ...options, captureEntry: secondCapture });
    expect(second.archived).toBe(true);
    const secondCoreBytes = readFileSync(join(publicDir, "v1.js"));
    const secondCaptureName = /v1-capture-sha256-[a-f0-9]{64}\.js/.exec(secondCoreBytes.toString("utf8"))?.[0];
    expect(secondCaptureName).toBeTruthy();
    expect(secondCaptureName).not.toBe(firstCaptureName);
    const secondCoreName = second.entries.find((entry: { path: string }) => !entry.path.endsWith(firstCoreName))?.path.split("/").pop();
    expect(secondCoreName).not.toBe(firstCoreName);

    // The old rolling core's capture and the old pinned core both survive the next release.
    expect(existsSync(join(publicDir, "releases", firstCaptureName!))).toBe(true);
    expect(existsSync(join(publicDir, "releases", firstCoreName))).toBe(true);
    expect(existsSync(join(publicDir, "releases", secondCaptureName!))).toBe(true);
    expect(existsSync(join(publicDir, "releases", secondCoreName))).toBe(true);

    const manifest = JSON.parse(readFileSync(join(publicDir, "releases.json"), "utf8"));
    expect(manifest).toHaveLength(2);
    const firstEntry = manifest.find((entry: { path: string }) => entry.path.endsWith(firstCoreName));
    const secondEntry = manifest.find((entry: { path: string }) => entry.path.endsWith(secondCoreName));
    expect(firstEntry.capture.path).toBe("/widget/releases/" + firstCaptureName);
    expect(secondEntry.capture.path).toBe("/widget/releases/" + secondCaptureName);
    for (const entry of manifest) {
      expect(existsSync(join(publicDir, entry.path.replace(/^\/widget\//, "")))).toBe(true);
      expect(existsSync(join(publicDir, entry.capture.path.replace(/^\/widget\//, "")))).toBe(true);
    }
    // Both cores and both captures are preserved in the version-controlled archive.
    expect(readdirSync(archiveDir).sort()).toEqual(
      [firstCoreName, firstCaptureName, secondCoreName, secondCaptureName, "releases.json"].sort(),
    );

    // The deploy receives the current cumulative manifest independently of the
    // source revision. A historical archive cannot satisfy it, even on rollback.
    const baselinePath = join(temp, "current-release-baseline.json");
    writeFileSync(baselinePath, JSON.stringify(manifest));
    const rollbackPublic = join(temp, "rollback", "widget");
    const rollback = {
      ...options, production: true, baselinePath, captureEntry: firstCapture, publicDir: rollbackPublic,
      distDir: join(temp, "rollback-dist"),
    };
    await expect(buildWidget({ ...rollback, archiveDir: historicalArchive })).rejects.toThrow("Missing or changed published release");
    expect(existsSync(rollbackPublic)).toBe(false);
    expect(existsSync(rollback.distDir)).toBe(false);
    expect(JSON.parse(readFileSync(join(archiveDir, "releases.json"), "utf8"))).toEqual(manifest);
    // A stale checkout contains a self-consistent archive and manifest. It
    // must still fail without a current baseline from outside that checkout.
    const staleBuild = buildWidget({
      ...rollback, archiveDir: historicalArchive, baselinePath: undefined, publicDir,
    });
    // Check the output even if an unsafe build unexpectedly succeeds.
    const staleOutcome = await staleBuild.then(() => null, (error) => error);
    expect(readdirSync(join(publicDir, "releases")).sort()).toEqual(
      [firstCoreName, firstCaptureName, secondCoreName, secondCaptureName].sort(),
    );
    expect(staleOutcome?.message).toContain("requires PINFORTH_WIDGET_RELEASE_BASELINE");
    await expect(buildWidget({ ...rollback, captureEntry: secondCapture, apiUrl: "https://different-api.example.test" }))
      .rejects.toThrow("Production rolling widget is not in the durable archive");

    const cleanRollback = await buildWidget(rollback);
    expect(cleanRollback.archived).toBe(false);
    expect(readFileSync(join(rollbackPublic, "v1.js"))).toEqual(firstCoreBytes);
    for (const name of [firstCoreName, firstCaptureName, secondCoreName, secondCaptureName]) {
      expect(readFileSync(join(rollbackPublic, "releases", name))).toEqual(readFileSync(join(archiveDir, name)));
    }

    // The current release can add to the last published baseline.
    await buildWidget({ ...rollback, baselinePath: join(historicalArchive, "releases.json"), captureEntry: secondCapture });
    expect(readFileSync(join(rollbackPublic, "v1.js"))).toEqual(secondCoreBytes);
  }, 30_000);

  it("requires a prepared release on production deploys, including when Vercel hides VERCEL_ENV", async () => {
    temp = mkdtempSync(join(tmpdir(), "pinforth-widget-production-"));
    const options = { archiveDir: join(temp, "releases"), publicDir: join(temp, "public"), distDir: join(temp, "dist") };
    for (const vercelEnv of ["production", ""]) {
      vi.stubEnv("VERCEL_ENV", vercelEnv);
      await expect(buildWidget({ ...options, apiUrl: "https://api.example.test" })).rejects.toThrow("requires PINFORTH_WIDGET_RELEASE_BASELINE");
      expect(existsSync(options.publicDir)).toBe(false);
    }
    // Local and CI builds use a local API and need no release.
    const local = await buildWidget({ ...options, apiUrl: "http://localhost:4000" });
    expect(local.archived).toBe(false);
  }, 30_000);

  it("leaves the archive alone in ordinary and preview builds, even with NODE_ENV=production", async () => {
    temp = mkdtempSync(join(tmpdir(), "pinforth-widget-preview-"));
    const archiveDir = join(temp, "releases");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "preview");
    const built = await buildWidget({
      apiUrl: "https://api.preview.example.test", archiveDir,
      publicDir: join(temp, "public"), distDir: join(temp, "dist"),
    });
    expect(built.archived).toBe(false);
    expect(readdirSync(archiveDir)).toEqual([]);
    expect(existsSync(join(temp, "public", "v1.js"))).toBe(true);
    expect(readdirSync(join(temp, "public", "releases"))).toHaveLength(1);
  }, 30_000);
});
