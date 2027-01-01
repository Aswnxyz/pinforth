// Builds the synchronous widget entry point and the content-addressed capture script.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const integrityFor = (bytes) => "sha384-" + createHash("sha384").update(bytes).digest("base64");
const nameFor = (prefix, bytes) => prefix + "-sha256-" + createHash("sha256").update(bytes).digest("hex") + ".js";
const captureName = /^v1-capture-sha256-[a-f0-9]{64}\.js$/;
const coreName = /^v1-sha256-[a-f0-9]{64}\.js$/;
const captureReference = /(v1-capture-sha256-[a-f0-9]{64}\.js) (sha384-[A-Za-z0-9+/=]+)/;

function checkBudget(label, bytes, budgetKB) {
  const sizeKB = gzipSync(bytes).length / 1024;
  console.log(label + ": " + sizeKB.toFixed(1) + " KB gzipped (budget " + budgetKB + " KB)");
  if (sizeKB > budgetKB) throw new Error(label + " exceeded its gzipped size budget.");
}

function isPublicHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function archiveFile(dir, name, bytes) {
  try {
    writeFileSync(resolve(dir, name), bytes, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST" || !readFileSync(resolve(dir, name)).equals(Buffer.from(bytes))) throw error;
  }
}

function readReleaseBaseline(path) {
  const baseline = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(baseline) || !baseline.length) throw new Error("Invalid or empty published widget release manifest.");
  const paths = new Set();
  for (const entry of baseline) {
    if (!entry || typeof entry.path !== "string" || typeof entry.integrity !== "string" || paths.has(entry.path)) {
      throw new Error("Invalid published widget release entry.");
    }
    paths.add(entry.path);
  }
  return baseline;
}

function verifyReleaseBaseline(baseline, entries, production) {
  const available = new Map(entries.map((entry) => [entry.path, entry]));
  for (const required of baseline) {
    const archived = available.get(required.path);
    if (!archived || archived.integrity !== required.integrity ||
      archived.capture?.path !== required.capture?.path || archived.capture?.integrity !== required.capture?.integrity ||
      Boolean(archived.capture) !== Boolean(required.capture)) {
      throw new Error("Incomplete widget archive. Missing or changed published release: " + required.path);
    }
  }
  if (production && available.size !== baseline.length) {
    throw new Error("Production widget archive includes releases absent from the cumulative manifest.");
  }
}

export async function buildWidget(options = {}) {
  const pkg = options.pkg ?? packageDir;
  const dev = options.dev ?? process.argv.includes("--dev");
  const noArchive = options.noArchive ?? process.argv.includes("--no-archive");
  const configuredApiUrl = options.apiUrl ?? process.env.NEXT_PUBLIC_API_URL;
  const apiUrl = configuredApiUrl || "http://localhost:4000";
  const publicHttps = isPublicHttpsUrl(apiUrl);
  const release = options.archive ?? process.argv.includes("--archive");
  // NODE_ENV is "production" in many preview builds too, so it doesn't count. Vercel only
  // sets VERCEL_ENV when a project setting allows it: without it, a public API URL counts.
  const { VERCEL_ENV } = process.env;
  const production = options.production ?? (process.argv.includes("--production") || VERCEL_ENV === "production" ||
    (!VERCEL_ENV && publicHttps && !release && !dev && !noArchive));

  if (production && (dev || noArchive)) throw new Error("Production widget builds require the verified release archive.");
  // Prepare exact release bytes outside deployment. Production only consumes
  // the durable inputs, so an ephemeral deploy cannot publish unarchived bytes.
  const archive = !production && !dev && !noArchive && release;
  const releases = options.archiveDir ?? (process.env.PINFORTH_WIDGET_ARCHIVE_DIR || resolve(pkg, "releases"));
  const recordPath = resolve(releases, "releases.json");
  const suppliedBaseline = options.baselinePath ?? process.env.PINFORTH_WIDGET_RELEASE_BASELINE;
  if (production && !suppliedBaseline) {
    throw new Error("Production requires PINFORTH_WIDGET_RELEASE_BASELINE to point to the current published release manifest supplied independently of the application revision.");
  }
  const archiveRecord = existsSync(recordPath) ? recordPath : null;
  if (production && !archiveRecord) {
    throw new Error("No widget release has been prepared. Run \"pnpm --filter @pinforth/widget release\" with the production NEXT_PUBLIC_API_URL and commit packages/widget/releases.");
  }
  const baselinePath = suppliedBaseline || archiveRecord;
  const baseline = (production || archive) && baselinePath ? readReleaseBaseline(baselinePath) : null;

  if ((archive || production) && !configuredApiUrl) {
    throw new Error("Set NEXT_PUBLIC_API_URL before building a production or archived widget.");
  }
  if ((archive || production) && !publicHttps) {
    throw new Error("Use a public HTTPS API URL without credentials, query or fragment when archiving.");
  }

  const buildOptions = {
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2020", "chrome90", "firefox90", "safari15"],
    minify: !dev,
    sourcemap: dev ? "inline" : false,
    legalComments: "none",
  };

  const captureBuild = await esbuild.build({
    ...buildOptions,
    entryPoints: [options.captureEntry ?? resolve(pkg, "src/screenshot-renderer.ts")],
    write: false,
  });
  const captureBytes = captureBuild.outputFiles[0].contents;
  const chunk = nameFor("v1-capture", captureBytes);
  const coreOptions = {
    ...buildOptions,
    entryPoints: [options.coreEntry ?? resolve(pkg, "src/index.ts")],
    define: {
      __PINFORTH_API__: JSON.stringify(apiUrl),
      __PINFORTH_CAPTURE__: JSON.stringify(chunk + " " + integrityFor(captureBytes)),
    },
  };

  if (dev) {
    const demo = options.demoDir ?? resolve(pkg, "demo");
    const demoReleases = resolve(demo, "releases");
    mkdirSync(demoReleases, { recursive: true });
    writeFileSync(resolve(demoReleases, chunk), captureBytes);
    const ctx = await esbuild.context({ ...coreOptions, outfile: resolve(demo, "widget.js") });
    await ctx.watch();
    const { port } = await ctx.serve({ servedir: demo, port: 5500 });
    console.log("Demo: http://localhost:" + port + " (API: " + apiUrl + "). Restart after editing the capture renderer.");
    return;
  }

  const coreBuild = await esbuild.build({ ...coreOptions, write: false });
  const coreBytes = coreBuild.outputFiles[0].contents;
  checkBudget("widget.js", coreBytes, 30);
  checkBudget("capture", captureBytes, 12);
  if (!production) mkdirSync(releases, { recursive: true });
  const core = nameFor("v1", coreBytes);
  if (archive) {
    // Archive the dependency first, so an interrupted release cannot leave a core without it.
    for (const [name, bytes] of [[chunk, captureBytes], [core, coreBytes]]) {
      archiveFile(releases, name, bytes);
    }
    console.log("Archived " + core + " and " + chunk + ". Commit both, with releases.json, before deploying.");
  }

  const artifacts = new Map();
  for (const name of readdirSync(releases).filter((file) => file.endsWith(".js")).sort()) {
    const bytes = readFileSync(resolve(releases, name));
    const prefix = captureName.test(name) ? "v1-capture" : "v1";
    if (name !== nameFor(prefix, bytes)) throw new Error("Widget release does not match its filename: " + name);
    artifacts.set(name, bytes);
  }
  const entryFor = (name, bytes) => ({ path: "/widget/releases/" + name, integrity: integrityFor(bytes) });
  const entries = [];
  for (const [name, bytes] of artifacts) {
    if (!coreName.test(name)) continue;
    const entry = entryFor(name, bytes);
    const referenced = captureReference.exec(bytes.toString("utf8"));
    if (referenced) {
      const [, dependency, integrity] = referenced;
      const archived = artifacts.get(dependency);
      if (!archived || integrityFor(archived) !== integrity) {
        throw new Error("Missing or changed capture dependency for " + name + ": " + dependency);
      }
      entry.capture = entryFor(dependency, archived);
    }
    entries.push(entry);
  }
  if (production) {
    if (!artifacts.has(core) || !artifacts.has(chunk)) {
      throw new Error("Production rolling widget is not in the durable archive. Run \"pnpm --filter @pinforth/widget release\" with this NEXT_PUBLIC_API_URL and commit " + core + " and " + chunk + " before deploying.");
    }
  }
  if (baseline) verifyReleaseBaseline(baseline, entries, false);
  if (production) verifyReleaseBaseline(readReleaseBaseline(archiveRecord), entries, true);
  const manifest = JSON.stringify(entries, null, 2) + "\n";
  if (archive) writeFileSync(recordPath, manifest);
  // The rolling integration still needs its own content-addressed chunk.
  artifacts.set(chunk, captureBytes);

  const dist = options.distDir ?? resolve(pkg, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(resolve(dist, "widget.js"), coreBytes);
  const publicDir = options.publicDir ?? process.env.PINFORTH_WIDGET_PUBLIC_DIR ?? resolve(pkg, "../../apps/web/public/widget");
  const pinnedDir = resolve(publicDir, "releases");
  mkdirSync(pinnedDir, { recursive: true });
  for (const name of readdirSync(pinnedDir)) {
    if ((coreName.test(name) || captureName.test(name)) && !artifacts.has(name)) unlinkSync(resolve(pinnedDir, name));
  }
  for (const [name, bytes] of artifacts) writeFileSync(resolve(pinnedDir, name), bytes);
  writeFileSync(resolve(publicDir, "v1.js"), coreBytes);
  writeFileSync(resolve(publicDir, "releases.json"), manifest);
  return { core: coreBytes, capture: captureBytes, artifacts, entries, archived: archive };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await buildWidget();
}
