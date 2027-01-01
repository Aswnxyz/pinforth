// Real-browser regression checks. Runs in plain Node (not happy-dom) and drives
// an installed Chromium over CDP. The Vitest wrapper executes this script.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { buildWidget } from "../../scripts/build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const widgetDir = resolve(here, "../..");
const shotsDir = process.env.PINFORTH_WIDGET_SHOTS;
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

function findBrowser() {
  const explicit = [process.env.PINFORTH_CHROMIUM, process.env.CHROMIUM_PATH].filter(Boolean);
  for (const candidate of explicit) if (candidate && existsSync(candidate)) return candidate;
  const candidates = [];
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      const root = join(local, "ms-playwright");
      if (existsSync(root)) {
        for (const entry of readdirSync(root).filter((name) => name.startsWith("chromium-")).sort().reverse()) {
          candidates.push(
            join(root, entry, "chrome-win64", "chrome.exe"),
            join(root, entry, "chrome-win", "chrome.exe"),
            join(root, entry, "chrome-win32", "chrome.exe"),
          );
        }
      }
    }
    candidates.push(
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push("/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable");
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message || "CDP error"));
        else pending.resolve(message.result);
      }
    });
    socket.addEventListener("close", () => {
      for (const pending of this.pending.values()) pending.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.socket.close(); } catch { /* ignore */ }
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, timeout = 15000, label = "condition") {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await wait(75);
  }
  throw new Error("Timed out waiting for " + label + (lastError ? ": " + lastError.message : ""));
}

async function bundle(code, name) {
  const result = await esbuild.build({
    stdin: { contents: code, resolveDir: widgetDir, loader: "ts" },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["chrome90"],
    write: false,
    legalComments: "none",
  });
  return result.outputFiles[0].text;
}

const rendererBundle = await bundle(
  'import { renderScreenshot } from "./src/screenshot-renderer"; window.__pfRender = { renderScreenshot };',
  "renderer",
);
const pickerBundle = await bundle(
  'import { startPicker } from "./src/ui/picker"; import { buildSelector, normalizePickTarget, describeElement } from "./src/capture"; window.__pfPicker = { startPicker, buildSelector, normalizePickTarget, describeElement };',
  "picker",
);

const baseCss = `
* { box-sizing: border-box; }
body { margin: 0; font-family: Arial, Helvetica, sans-serif; background: #fff; color: #1a1a1a; }
#fixture { position: relative; }
[popover] { inset: auto; margin: 0; padding: 0; border: 0; background: transparent; overflow: visible; color: inherit; }
.highlight { position: fixed; z-index: 2147483646; pointer-events: none; border: 2px solid #E8743B; border-radius: 3px; background: rgb(232 116 59 / 0.12); display: none; }
.highlight-label { position: absolute; left: -2px; bottom: 100%; margin-bottom: 4px; max-width: 280px; padding: 2px 6px; border-radius: 4px; background: #E8743B; color: #fff; font: 600 12px/1.5 monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.banner { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 2147483647; display: flex; gap: 8px; padding: 8px 12px; background: #24352B; color: #fff; }
.banner button { color: #000; }
`;

// Installed by the fixture website before Pinforth loads. The host owns its
// Capture Handle configuration; Pinforth must never read or rewrite it.
const captureGuardHtml = `<script>
window.__pfHostCaptureHandle = "host-owned-capture-handle";
window.__pfCaptureHandleCalls = [];
window.__pfCaptureHandleReads = [];
(() => {
  const media = navigator.mediaDevices;
  if (!media || typeof media.setCaptureHandleConfig !== "function") return;
  const original = media.setCaptureHandleConfig.bind(media);
  original({ handle: window.__pfHostCaptureHandle, exposeOrigin: true, permittedOrigins: [location.origin] });
  try {
    Object.defineProperty(media, "setCaptureHandleConfig", {
      configurable: true,
      value(config) { window.__pfCaptureHandleCalls.push(config); return original(config); },
    });
    window.__pfHostCaptureGuard = true;
  } catch (error) {
    window.__pfHostCaptureGuardError = String(error);
  }
})();
(() => {
  const proto = window.MediaStreamTrack && window.MediaStreamTrack.prototype;
  if (!proto || typeof proto.getCaptureHandle !== "function") return;
  const original = proto.getCaptureHandle;
  try {
    Object.defineProperty(proto, "getCaptureHandle", {
      configurable: true,
      value() { window.__pfCaptureHandleReads.push(true); return original.call(this); },
    });
  } catch (error) {
    window.__pfCaptureHandleReadError = String(error);
  }
})();
</script>`;

const baseHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Widget capture regression fixture</title>
<style id="base-style">${baseCss}</style>
<style id="extra-style"></style>
${captureGuardHtml}
<script src="/renderer.js"></script>
<script src="/picker.js"></script>
<script>
window.__pfInspect = async (selector, point, save) => {
  const element = document.querySelector(selector);
  if (!element) return { error: "Missing fixture element: " + selector };
  window.__pfLast = null;
  let result;
  try {
    result = await window.__pfRender.renderScreenshot(element, point, new AbortController().signal);
  } catch (error) {
    return { error: String((error && error.message) || error) };
  }
  const blob = result.blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const rect = element.getBoundingClientRect();
  const vv = window.visualViewport;
  const visible = {
    left: vv ? vv.offsetLeft : 0,
    top: vv ? vv.offsetTop : 0,
    right: vv ? vv.offsetLeft + vv.width : window.innerWidth,
    bottom: vv ? vv.offsetTop + vv.height : window.innerHeight,
  };
  const crop = {
    left: Math.max(visible.left, rect.left),
    top: Math.max(visible.top, rect.top),
    right: Math.min(visible.right, rect.right),
    bottom: Math.min(visible.bottom, rect.bottom),
  };
  window.__pfLast = { width: canvas.width, height: canvas.height, pixels: pixels.data, crop };
  const rectJson = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
  return {
    width: canvas.width,
    height: canvas.height,
    blobType: blob.type,
    blobSize: blob.size,
    warnings: (result.warnings || []).map((warning) => ({ code: warning.code, message: warning.message })),
    partial: !!result.partial,
    crop,
    rect: rectJson,
    dataUrl: save ? canvas.toDataURL("image/png") : undefined,
  };
};
window.__pfCount = (region, kind) => {
  if (!window.__pfLast) return 0;
  const { width, height, pixels, crop } = window.__pfLast;
  const cropWidth = crop.right - crop.left;
  const cropHeight = crop.bottom - crop.top;
  if (cropWidth <= 0 || cropHeight <= 0) return 0;
  const scaleX = width / cropWidth;
  const scaleY = height / cropHeight;
  const x0 = Math.max(0, Math.floor((region.left - crop.left) * scaleX));
  const y0 = Math.max(0, Math.floor((region.top - crop.top) * scaleY));
  const x1 = Math.min(width, Math.ceil((region.right - crop.left) * scaleX));
  const y1 = Math.min(height, Math.ceil((region.bottom - crop.top) * scaleY));
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const index = (y * width + x) * 4;
      const r = pixels[index], g = pixels[index + 1], b = pixels[index + 2];
      let match = false;
      switch (kind) {
        case "secretRed": match = r > 200 && g < 40 && b < 40; break;
        case "dark": match = r < 90 && g < 90 && b < 90; break;
        case "white": match = r > 250 && g > 250 && b > 250; break;
        case "green": match = Math.abs(r - 79) < 25 && Math.abs(g - 122) < 25 && Math.abs(b - 53) < 25; break;
        case "blue": match = Math.abs(r - 31) < 25 && Math.abs(g - 111) < 25 && Math.abs(b - 181) < 25; break;
        case "orange": match = Math.abs(r - 240) < 25 && Math.abs(g - 178) < 30 && Math.abs(b - 59) < 35; break;
        case "lightBlue": match = Math.abs(r - 147) < 30 && Math.abs(g - 204) < 30 && Math.abs(b - 255) < 25; break;
        case "widgetPurple": match = Math.abs(r - 120) < 20 && Math.abs(g - 20) < 30 && Math.abs(b - 160) < 30; break;
      }
      if (match) count++;
    }
  }
  return count;
};
window.__pfCountCanvas = (canvas, kind) => {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let count = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    let match = false;
    switch (kind) {
      case "lightBlue": match = Math.abs(r - 147) < 30 && Math.abs(g - 204) < 30 && Math.abs(b - 255) < 25; break;
      case "widgetPurple": match = Math.abs(r - 120) < 20 && Math.abs(g - 20) < 30 && Math.abs(b - 160) < 30; break;
      case "secretRed": match = r > 200 && g < 40 && b < 40; break;
    }
    if (match) count++;
  }
  return count;
};
window.__pfStartPicker = () => new Promise((resolvePromise) => {
  const old = document.querySelector("#pick-layer");
  if (old) old.remove();
  const layer = document.createElement("div");
  layer.id = "pick-layer";
  document.body.append(layer);
  let settled = false;
  const done = (value) => {
    if (settled) return;
    settled = true;
    resolvePromise(value);
  };
  window.__pfPickerInstance = window.__pfPicker.startPicker({
    layer,
    isOwn: () => false,
    onPick: (element, point) => done({
      id: element.id || null,
      tag: element.localName,
      selector: window.__pfPicker.buildSelector(element),
      point,
      highlighted: true,
    }),
    onCancel: () => done({ cancelled: true }),
    onPage: () => done({ page: true }),
  });
});
</script>
</head>
<body>
<div id="fixture"></div>
</body>
</html>`;

// Build two consecutive production releases into isolated directories. The
// final public directory must serve both pinned cores and both captures.
const archiveRoot = mkdtempSync(join(tmpdir(), "pinforth-widget-browser-archive-"));
const archiveDir = join(archiveRoot, "releases");
const archivePublicDir = join(archiveRoot, "public", "widget");
const archiveDistDir = join(archiveRoot, "dist");
mkdirSync(archiveDir, { recursive: true });
const firstCaptureEntry = join(archiveRoot, "capture-one.js");
const secondCaptureEntry = join(archiveRoot, "capture-two.js");
writeFileSync(firstCaptureEntry, 'window.__pinforthCaptureMarker = "first-release";\n');
writeFileSync(secondCaptureEntry, 'window.__pinforthCaptureMarker = "second-release";\n');
const buildCommon = {
  apiUrl: "https://api.example.test",
  archive: true,
  archiveDir,
  publicDir: archivePublicDir,
  distDir: archiveDistDir,
};
const firstRelease = await buildWidget({ ...buildCommon, captureEntry: firstCaptureEntry });
const firstRollingCore = readFileSync(join(archivePublicDir, "v1.js"));
const secondRelease = await buildWidget({ ...buildCommon, captureEntry: secondCaptureEntry });
const secondRollingCore = readFileSync(join(archivePublicDir, "v1.js"));
const firstCaptureName = /v1-capture-sha256-[a-f0-9]{64}\.js/.exec(firstRollingCore.toString("utf8"))?.[0];
const secondCaptureName = /v1-capture-sha256-[a-f0-9]{64}\.js/.exec(secondRollingCore.toString("utf8"))?.[0];
assert.ok(firstCaptureName && secondCaptureName, "rolling cores embed a capture filename");
assert.notEqual(firstCaptureName, secondCaptureName, "the two releases use different capture hashes");
assert.ok(firstRelease.archived && secondRelease.archived, "release preparation archives both builds");

const selectionWidgetDir = join(archiveRoot, "selection-widget");
await buildWidget({
  apiUrl: "https://api.example.test", noArchive: true,
  publicDir: selectionWidgetDir, archiveDir: join(archiveRoot, "selection-archive"),
  distDir: join(archiveRoot, "selection-dist"),
});
let captureRequested = false;
let releaseCapture;
const captureGate = new Promise((resolve) => { releaseCapture = resolve; });

const server = createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
  const send = (status, type, body) => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  };
  if (pathname === "/") return send(200, "text/html; charset=utf-8", baseHtml);
  if (pathname === "/iframe-form") return send(200, "text/html; charset=utf-8", `<!doctype html>
    <body style="margin:0;background:white"><form data-pinforth-private>
      <input style="background:#e60000;color:white;width:140px;height:36px" value="Synthetic private value">
    </form><script>parent.postMessage("iframe form ready", "*");</script></body>`);
  if (pathname === "/renderer.js") return send(200, "text/javascript; charset=utf-8", rendererBundle);
  if (pathname === "/picker.js") return send(200, "text/javascript; charset=utf-8", pickerBundle);
  if (pathname === "/selection-fixture") return send(200, "text/html; charset=utf-8", `<!doctype html>
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Widget capture regression fixture</title>${captureGuardHtml}<script src="/selection-widget/v1.js"></script></head>
    <body style="margin:0;background:#f4f8f4"><main style="padding:40px"><button id="original" style="display:block;width:200px;height:65px;background:#93ccff">Original button</button></main></body></html>`);
  if (pathname === "/wrong-tab-main") return send(200, "text/html; charset=utf-8",
    baseHtml.replace("<title>Widget capture regression fixture</title>", "<title>Wrong-tab main fixture</title>"));
  if (pathname === "/wrong-tab-other") return send(200, "text/html; charset=utf-8", `<!doctype html>
    <html><head><meta charset="utf-8"><title>Other wrong-tab target</title></head>
    <body style="margin:0;background:#ff0000"><div id="wrong-tab-content" style="width:300px;height:120px;margin:40px;background:#ff0000">OTHER TAB CONTENT</div></body></html>`);
  if (pathname.startsWith("/selection-widget/")) {
    const relative = pathname.slice("/selection-widget/".length);
    const file = resolve(selectionWidgetDir, relative);
    if (!file.startsWith(resolve(selectionWidgetDir) + sep) || !existsSync(file)) return send(404, "text/plain", "Not found");
    const bytes = readFileSync(file);
    if (relative.startsWith("releases/")) {
      captureRequested = true;
      void captureGate.then(() => send(200, "text/javascript; charset=utf-8", bytes));
      return;
    }
    return send(200, "text/javascript; charset=utf-8", bytes);
  }
  if (pathname.startsWith("/widget/")) {
    const relative = pathname.slice("/widget/".length);
    const file = resolve(archivePublicDir, relative);
    if (!file.startsWith(resolve(archivePublicDir) + sep) || !existsSync(file)) return send(404, "text/plain", "Not found");
    const type = file.endsWith(".json") ? "application/json" : "text/javascript; charset=utf-8";
    return send(200, type, readFileSync(file));
  }
  if (pathname === "/favicon.ico") return send(204, "text/plain", "");
  return send(404, "text/plain", "Not found");
});

let browserProcess;
let cdp;
let userDataDir;
const cleanup = () => {
  releaseCapture();
  try { cdp?.close(); } catch { /* ignore */ }
  try { browserProcess?.kill(); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  try { rmSync(archiveRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  if (userDataDir) {
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
};

try {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.log("SKIP: Chromium is unavailable; set PINFORTH_CHROMIUM to run browser regressions.");
    process.exit(0);
  }
  console.log("Chromium: " + browserPath);
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const serverAddress = server.address();
  const pageOrigin = "http://127.0.0.1:" + serverAddress.port;
  const port = await freePort();
  userDataDir = mkdtempSync(join(tmpdir(), "pinforth-widget-chromium-"));
  browserProcess = spawn(browserPath, [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--use-fake-ui-for-media-stream",
    "--enable-usermedia-screen-capturing",
    "--auto-select-tab-capture-source-by-title=Widget capture regression fixture",
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + userDataDir,
    "--window-size=1100,900",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  browserProcess.stderr.on("data", (chunk) => { stderr += String(chunk); });
  browserProcess.on("exit", (code) => {
    if (code && code !== 0 && stderr) console.error("Chromium exited " + code + ": " + stderr.slice(-2000));
  });
  await waitFor(async () => {
    const response = await fetch("http://127.0.0.1:" + port + "/json/version");
    return response.ok;
  }, 20000, "Chromium DevTools");
  let pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  let page = pages.find((target) => target.type === "page");
  if (!page) {
    const created = await fetch("http://127.0.0.1:" + port + "/json/new?" + encodeURIComponent("about:blank"), { method: "PUT" });
    page = await created.json();
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolvePromise, reject) => {
    socket.addEventListener("open", resolvePromise, { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not connect to Chromium CDP")), { once: true });
  });
  cdp = new Cdp(socket);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url: pageOrigin + "/" });
  await cdp.send("Page.bringToFront");

  const evaluate = async (expression, { userGesture = false } = {}) => {
    const response = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture });
    if (response.exceptionDetails) {
      const description = response.exceptionDetails.exception?.description || response.exceptionDetails.text || "Evaluation failed";
      throw new Error(description);
    }
    return response.result.value;
  };

  await waitFor(async () => {
    try {
      return await evaluate("document.readyState === 'complete' && Boolean(window.__pfRender && window.__pfPicker && window.__pfInspect)");
    } catch {
      return false;
    }
  }, 10000, "fixture page load");

  const setViewport = async (width, height, { deviceScaleFactor = 1, mobile = false } = {}) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile });
  };

  const loadFixture = async (html, css = "") => {
    await evaluate(`(() => {
      document.getElementById("fixture").innerHTML = ${JSON.stringify(html)};
      document.getElementById("extra-style").textContent = ${JSON.stringify(css)};
      window.scrollTo(0, 0);
      window.__siteClicks = 0;
      return true;
    })()`);
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
  };

  const inspect = async (name, selector, point, { save = false, userGesture = true } = {}) => {
    const result = await evaluate(
      `window.__pfInspect(${JSON.stringify(selector)}, ${JSON.stringify(point)}, ${save ? "true" : "false"})`,
      { userGesture },
    );
    if (result.error) return result;
    if (save && shotsDir && result.dataUrl) {
      writeFileSync(join(shotsDir, name + ".png"), Buffer.from(result.dataUrl.split(",")[1], "base64"));
    }
    delete result.dataUrl;
    return result;
  };

  const count = (region, kind) =>
    evaluate(`window.__pfCount(${JSON.stringify(region)}, ${JSON.stringify(kind)})`);

  const rectOf = (selector) =>
    evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; })()`);

  const center = (rect, dx = 0, dy = 0) => ({ x: rect.left + rect.width / 2 + dx, y: rect.top + rect.height / 2 + dy });
  const clickPoint = async ({ x, y }) => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, clickCount: 1, x, y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", buttons: 0, clickCount: 1, x, y });
  };
  const near = (actual, expected, tolerance = 3, label = "dimension") => {
    assert.ok(Math.abs(actual - expected) <= tolerance, label + ": expected " + expected + "Â±" + tolerance + ", got " + actual);
  };

  const assertHostCaptureConfigUntouched = async (label) => {
    const state = await evaluate(`({
      calls: window.__pfCaptureHandleCalls ? window.__pfCaptureHandleCalls.length : 0,
      reads: window.__pfCaptureHandleReads ? window.__pfCaptureHandleReads.length : 0,
      guard: !!window.__pfHostCaptureGuard,
      guardError: window.__pfHostCaptureGuardError || null,
      readError: window.__pfCaptureHandleReadError || null,
    })`);
    assert.equal(state.guardError, null, "host capture guard installed: " + label);
    assert.equal(state.readError, null, "capture handle read guard installed: " + label);
    assert.equal(state.calls, 0, "Pinforth leaves host Capture Handle configuration unchanged: " + label);
    assert.equal(state.reads, 0, "Pinforth never reads host Capture Handle state: " + label);
  };
  await assertHostCaptureConfigUntouched("after fixture scripts load");

  // Both documents paint native pixels even though the parent scan stays in its own document.
  const iframeOrigins = [pageOrigin, "http://localhost:" + serverAddress.port];
  await evaluate(`(() => {
    window.__pfReadyFrames = [];
    window.addEventListener("message", (event) => {
      if (event.data === "iframe form ready") window.__pfReadyFrames.push(event.origin);
    });
  })()`);
  await loadFixture(
    iframeOrigins.map((origin, index) =>
      `<section id="iframe-target-${index}">Review target <iframe src="${origin}/iframe-form"></iframe></section>`).join(""),
    "section { width: 260px; height: 110px; margin: 12px; } iframe { display: block; width: 200px; height: 60px; }",
  );
  await waitFor(() => evaluate(`(${JSON.stringify(iframeOrigins)}).every((origin) => window.__pfReadyFrames.includes(origin))`),
    8000, "same-origin and cross-origin forms loaded");
  const iframeResults = [];
  for (const [index, label] of ["same-origin", "cross-origin"].entries()) {
    const selector = "#iframe-target-" + index;
    const result = await inspect(label + "-iframe", selector, center(await rectOf(selector)));
    const privatePixels = await count(await rectOf(selector + " iframe"), "secretRed");
    iframeResults.push({ label, error: result.error, privatePixels });
  }
  assert.ok(iframeResults.every(({ error, privatePixels }) => /embedded frame/i.test(error || "") && privatePixels === 0),
    "visible iframes must block both captures before retaining any pixels: " + JSON.stringify(iframeResults));

  // ------------------------------------------- closed shadow root privacy defect
  // A click-through opaque ::after inside a closed shadow root hides red text.
  // The former DOM-to-Canvas renderer could not inspect the closed root and
  // painted the covered text. Native region capture crops visible pixels only.
  await loadFixture(
    `<section id="defect-target">INTERNAL SECRET</section><div id="defect-host"></div>`,
    `#defect-target { position: relative; margin: 40px; width: 320px; height: 80px; background: #fff; color: #e60000; font: bold 22px/80px sans-serif; }
     #defect-host { position: fixed; inset: 0; pointer-events: none; }`,
  );
  const closedRootUnreadable = await evaluate(`(() => {
    const root = document.getElementById("defect-host").attachShadow({ mode: "closed" });
    const cover = document.createElement("div");
    cover.style.cssText = "position:fixed;left:40px;top:40px;width:320px;height:80px;pointer-events:none;z-index:10;";
    cover.innerHTML = '<style>::after{content:"";position:absolute;inset:0;background:#fff;display:block}</style>';
    root.append(cover);
    return document.getElementById("defect-host").shadowRoot === null;
  })()`);
  assert.equal(closedRootUnreadable, true, "closed shadow root is not readable from page script");
  const defectRect = await rectOf("#defect-target");
  const nativeDefect = await cdp.send("Page.captureScreenshot", {
    format: "png", clip: { x: defectRect.left, y: defectRect.top, width: defectRect.width, height: defectRect.height, scale: 1 },
  });
  if (shotsDir) writeFileSync(join(shotsDir, "closed-shadow-defect-page.png"), Buffer.from(nativeDefect.data, "base64"));
  const nativeDefectRed = await evaluate(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(nativeDefect.data)}), c => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    let red = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 200 && pixels[i + 1] < 40 && pixels[i + 2] < 40) red++;
    return red;
  })()`);
  assert.equal(nativeDefectRed, 0, "native browser pixels show the closed-shadow cover, not the hidden text");
  const defectShot = await inspect("closed-shadow-defect-pinforth", "#defect-target", center(defectRect), { save: true });
  assert.equal(defectShot.error, undefined, "closed shadow overlay does not abort native capture");
  assert.equal(await count(defectRect, "secretRed"), 0, "Pinforth capture never exposes text hidden behind a closed shadow root");
  assert.ok(await count(defectRect, "white") > 3000, "the visible opaque cover is captured as rendered");
  near(defectShot.width, defectRect.width, 3, "closed shadow capture width");
  near(defectShot.height, defectRect.height, 3, "closed shadow capture height");

  // --------------------------------------------- visible pixels, images and SVG
  await setViewport(1100, 1000);
  await loadFixture(`
    <div id="card" class="card">
      <img id="card-img" width="280" height="100" alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='280' height='100'%3E%3Crect width='280' height='100' fill='%231f6fb5'/%3E%3C/svg%3E">
      <svg id="card-svg" width="280" height="60" viewBox="0 0 280 60"><rect width="280" height="60" fill="#1f6fb5"/></svg>
      <div class="card-body"><h3>Card title</h3><p>Description text</p></div>
    </div>
    <button id="icon-button" class="icon-button" type="button"><svg width="18" height="18" viewBox="0 0 24 24"><rect width="24" height="24" fill="#f0b23b"/></svg><span>Add to cart</span></button>
    <div id="overlap-box" class="overlap-box"><div id="under-text">UNDER SECRET</div><div class="overlay"></div></div>
    <div id="clip-box" class="clip-box"><div class="spill"></div><div class="inside-label">Inside header</div></div>
    <div id="transformed" class="transformed">ROTATED SECRET</div>
    <section id="generated-target">INTERNAL SECRET</section>
    <button id="generated-label" aria-label="Pay"></button>
  `, `
    .card { width: 280px; background: #fff; border: 1px solid #ccc; margin: 10px; }
    .card .card-body { padding: 10px; }
    .card h3 { margin: 0 0 4px; font-size: 16px; }
    .card p { margin: 0; font-size: 13px; }
    .icon-button { display: inline-flex; align-items: center; gap: 8px; margin: 10px; padding: 10px 16px; background: #1d6f42; color: #fff; border: 0; font-weight: 700; }
    .overlap-box { width: 220px; height: 80px; position: relative; background: #e0f0ff; margin: 20px; }
    .overlap-box #under-text { position: absolute; left: 10px; top: 12px; color: #e60000; font-weight: 700; }
    .overlap-box .overlay { position: absolute; inset: 0; background: #4f7a35; }
    .clip-box { width: 200px; height: 90px; overflow: hidden; position: relative; background: #fdf1d6; border: 1px solid #d3a642; margin: 20px; }
    .clip-box .spill { position: absolute; left: 110px; top: 10px; width: 180px; height: 60px; background: #e60000; }
    .clip-box .inside-label { position: relative; padding: 8px; font-weight: 700; color: #333; }
    .transformed { width: 160px; padding: 10px; margin: 20px; transform: rotate(8deg); background: #fff; color: #e60000; font-weight: 700; }
    #generated-target { position: relative; margin: 20px; width: 260px; height: 60px; background: #fff; color: #e60000; font: 700 18px/60px sans-serif; }
    #generated-target::after { content: ""; position: absolute; inset: 0; background: #fff; pointer-events: none; }
    #generated-label { width: 200px; height: 70px; margin: 20px; display: block; background: #fff; border: 1px solid #ccc; }
    #generated-label::before { content: "PAY NOW"; font: 700 18px/70px sans-serif; color: #111; }
    #card, #icon-button, #overlap-box, #clip-box, #transformed, #generated-target, #generated-label { margin-bottom: 12px; }
  `);

  const cardImgRect = await rectOf("#card-img");
  const cardImgShot = await inspect("visible-image", "#card-img", center(cardImgRect), { save: true });
  assert.equal(cardImgShot.error, undefined);
  assert.equal(cardImgShot.warnings.length, 0, "images capture without approximation warnings");
  near(cardImgShot.width, cardImgRect.width, 3, "image width");
  near(cardImgShot.height, cardImgRect.height, 3, "image height");
  assert.ok(await count(cardImgRect, "blue") > cardImgRect.width * cardImgRect.height * 0.5, "actual image pixels are captured");

  const cardSvgRect = await rectOf("#card-svg");
  const cardSvgShot = await inspect("visible-svg", "#card-svg", center(cardSvgRect));
  assert.equal(cardSvgShot.error, undefined);
  assert.equal(cardSvgShot.warnings.length, 0, "SVG captures without placeholder warnings");
  assert.ok(await count(cardSvgRect, "blue") > cardSvgRect.width * cardSvgRect.height * 0.5, "actual SVG pixels are captured");

  const iconRect = await rectOf("#icon-button");
  const iconShot = await inspect("visible-icon-button", "#icon-button", center(iconRect), { save: true });
  assert.equal(iconShot.error, undefined);
  assert.equal(iconShot.warnings.length, 0, "icon buttons capture their real icon");
  assert.ok(await count(iconRect, "orange") > 20, "SVG icon pixels are present");
  assert.ok(await count(iconRect, "white") > 10, "button label is present");

  const overlapRect = await rectOf("#overlap-box");
  const overlapShot = await inspect("overlay-covered-text", "#overlap-box", center(overlapRect), { save: true });
  assert.equal(overlapShot.error, undefined);
  assert.equal(await count(overlapRect, "secretRed"), 0, "opaque overlay hides the covered text");
  assert.ok(await count(overlapRect, "green") > 1000, "the visible overlay itself is captured");

  const clipRect = await rectOf("#clip-box");
  const clipShot = await inspect("clipping-overflow", "#clip-box", { x: clipRect.left + 100, y: clipRect.top + 45 }, { save: true });
  assert.equal(clipShot.error, undefined);
  near(clipShot.width, clipRect.width, 3, "clipped capture width");
  assert.ok(await count({ left: clipRect.left + 130, top: clipRect.top + 15, right: clipRect.right - 2, bottom: clipRect.top + 65 }, "secretRed") > 100, "visible spill inside the clip renders");
  assert.equal(await count({ left: clipRect.left, top: clipRect.top, right: clipRect.left + 100, bottom: clipRect.bottom }, "secretRed"), 0, "clipped overflow never paints inside the other side");

  const transformedRect = await rectOf("#transformed");
  const transformedShot = await inspect("transformed-visible", "#transformed", center(transformedRect), { save: true });
  assert.equal(transformedShot.error, undefined);
  assert.equal(transformedShot.warnings.length, 0, "transforms capture actual pixels, not a placeholder");
  assert.ok(await count(transformedRect, "secretRed") > 20, "transformed visible text is rendered");

  const generatedRect = await rectOf("#generated-target");
  const generatedOverlay = await inspect("generated-overlay-covered", "#generated-target", center(generatedRect));
  assert.equal(generatedOverlay.error, undefined, "generated overlays capture visible pixels rather than aborting");
  assert.equal(await count(generatedRect, "secretRed"), 0, "generated overlay hides covered text");
  assert.ok(await count(generatedRect, "white") > 1000, "generated cover is shown");

  const generatedLabelRect = await rectOf("#generated-label");
  const generatedLabelShot = await inspect("generated-label-visible", "#generated-label", center(generatedLabelRect), { save: true });
  assert.equal(generatedLabelShot.error, undefined, "generated labels capture visible pixels");
  assert.ok(await count(generatedLabelRect, "dark") > 20, "generated primary label pixels are present");

  await loadFixture(`
    <section id="cleanup-target" style="width:220px;height:70px;margin:20px;background:#ddeeff;font:700 16px/70px sans-serif">Cleanup probe</section>
    <div data-pinforth-widget>
      <div style="position:fixed;left:20px;top:20px;width:260px;height:120px;background:rgb(120,20,160);z-index:2147483647"></div>
    </div>
  `);
  const cleanupRect = await rectOf("#cleanup-target");
  const cleanupProbe = await evaluate(`(async () => {
    const host = document.querySelector("[data-pinforth-widget]");
    const media = navigator.mediaDevices;
    const original = media.getDisplayMedia.bind(media);
    const own = Object.getOwnPropertyDescriptor(media, "getDisplayMedia");
    let options, stream;
    Object.defineProperty(media, "getDisplayMedia", {
      configurable: true, writable: true,
      value: async (opts) => { options = opts; stream = await original(opts); return stream; },
    });
    try {
      const result = await window.__pfInspect("#cleanup-target", { x: ${cleanupRect.left + 10}, y: ${cleanupRect.top + 10} }, true);
      return {
        result,
        options,
        states: stream ? stream.getTracks().map((track) => ({ kind: track.kind, state: track.readyState })) : null,
        audio: stream ? stream.getAudioTracks().length : null,
        hostDisplay: host.style.display,
        redacted: await window.__pfCount(${JSON.stringify(cleanupRect)}, "widgetPurple"),
        visibleText: await window.__pfCount(${JSON.stringify(cleanupRect)}, "dark"),
        handleCalls: window.__pfCaptureHandleCalls ? window.__pfCaptureHandleCalls.length : 0,
        handleReads: window.__pfCaptureHandleReads ? window.__pfCaptureHandleReads.length : 0,
      };
    } finally {
      if (own) Object.defineProperty(media, "getDisplayMedia", own);
      else delete media.getDisplayMedia;
    }
  })()`, { userGesture: true });
  assert.equal(cleanupProbe.result.error, undefined, "real region capture works");
  assert.equal(cleanupProbe.options.preferCurrentTab, true, "current tab is preferred");
  assert.equal(cleanupProbe.options.audio, false, "capture requests no audio");
  assert.deepEqual(cleanupProbe.options.video, { displaySurface: "browser" }, "capture asks for a browser tab");
  assert.deepEqual(cleanupProbe.states, [{ kind: "video", state: "ended" }], "the single video track is stopped after one frame");
  assert.equal(cleanupProbe.audio, 0, "no audio track is created");
  assert.equal(cleanupProbe.hostDisplay, "", "the widget host is restored after capture");
  assert.equal(cleanupProbe.redacted, 0, "the widget UI is hidden from captured pixels");
  assert.ok(cleanupProbe.visibleText > 20, "the page content behind the hidden widget is captured");
  assert.ok(cleanupProbe.result.dataUrl?.startsWith("data:image/png"), "probe result is a PNG");
  assert.equal(cleanupProbe.handleCalls, 0, "real capture leaves host Capture Handle configuration unchanged");
  assert.equal(cleanupProbe.handleReads, 0, "real capture never reads host Capture Handle state");
  await assertHostCaptureConfigUntouched("after real capture");

  // Real capture cancel and immediate retake leave host configuration alone.
  const cancelRetakeProbe = await evaluate(`(async () => {
    const target = document.getElementById("cleanup-target");
    const rect = target.getBoundingClientRect();
    const point = { x: rect.left + 10, y: rect.top + 10 };
    const media = navigator.mediaDevices;
    const own = Object.getOwnPropertyDescriptor(media, "getDisplayMedia");
    const original = media.getDisplayMedia.bind(media);
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    let streamRef = null;
    Object.defineProperty(media, "getDisplayMedia", {
      configurable: true, writable: true,
      value: async (opts) => {
        const stream = await original(opts);
        streamRef = stream;
        await gate;
        return stream;
      },
    });
    try {
      const controller = new AbortController();
      const pending = window.__pfRender.renderScreenshot(target, point, controller.signal);
      const deadline = performance.now() + 4000;
      while (!streamRef) {
        if (performance.now() > deadline) throw new Error("capture stream never started");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      controller.abort();
      releaseGate();
      let error = null;
      try { await pending; } catch (caught) { error = String(caught && caught.message); }
      const cancelledStates = streamRef.getTracks().map((track) => track.readyState);
      if (own) Object.defineProperty(media, "getDisplayMedia", own);
      else delete media.getDisplayMedia;
      const retake = await window.__pfRender.renderScreenshot(target, point, new AbortController().signal);
      return {
        error,
        cancelledStates,
        retakeSize: retake.blob.size,
        handleCalls: window.__pfCaptureHandleCalls ? window.__pfCaptureHandleCalls.length : 0,
        handleReads: window.__pfCaptureHandleReads ? window.__pfCaptureHandleReads.length : 0,
      };
    } finally {
      if (own) Object.defineProperty(media, "getDisplayMedia", own);
      else delete media.getDisplayMedia;
    }
  })()`, { userGesture: true });
  assert.match(cancelRetakeProbe.error || "", /cancelled/i, "cancelled real capture rejects");
  assert.deepEqual(cancelRetakeProbe.cancelledStates, ["ended"], "cancelled real capture stops the late tab stream");
  assert.ok(cancelRetakeProbe.retakeSize > 0, "retake after cancel succeeds");
  assert.equal(cancelRetakeProbe.handleCalls, 0, "cancel and retake leave host Capture Handle configuration unchanged");
  assert.equal(cancelRetakeProbe.handleReads, 0, "cancel and retake never read host Capture Handle state");
  await assertHostCaptureConfigUntouched("after cancel and retake");

  // Protected content that appears while the permission prompt is open is
  // revalidated against the real stream before cropping or extracting a frame.
  const promptProtectedProbe = await evaluate(`(async () => {
    const target = document.getElementById("cleanup-target");
    const rect = target.getBoundingClientRect();
    const point = { x: rect.left + 10, y: rect.top + 10 };
    const media = navigator.mediaDevices;
    const own = Object.getOwnPropertyDescriptor(media, "getDisplayMedia");
    const original = media.getDisplayMedia.bind(media);
    let streamRef = null;
    Object.defineProperty(media, "getDisplayMedia", {
      configurable: true, writable: true,
      value: async (opts) => {
        const stream = await original(opts);
        streamRef = stream;
        const secret = document.createElement("div");
        secret.id = "late-private-region";
        secret.setAttribute("data-pinforth-private", "");
        secret.style.cssText = "position:fixed;inset:0;pointer-events:none;";
        document.body.append(secret);
        return stream;
      },
    });
    try {
      const result = await window.__pfInspect("#cleanup-target", point, false);
      return {
        result,
        states: streamRef ? streamRef.getTracks().map((track) => track.readyState) : null,
      };
    } finally {
      document.getElementById("late-private-region")?.remove();
      if (own) Object.defineProperty(media, "getDisplayMedia", own);
      else delete media.getDisplayMedia;
    }
  })()`, { userGesture: true });
  assert.match(promptProtectedProbe.result.error || "", /private or form content/i, "protected content added during prompting blocks capture");
  assert.deepEqual(promptProtectedProbe.states, ["ended"], "stream is stopped after post-prompt protected-content rejection");
  await assertHostCaptureConfigUntouched("after post-prompt protected-content rejection");

  // Layout changes during prompting invalidate the capture before cropping.
  const promptLayoutProbe = await evaluate(`(async () => {
    const target = document.getElementById("cleanup-target");
    const rect = target.getBoundingClientRect();
    const point = { x: rect.left + 10, y: rect.top + 10 };
    const media = navigator.mediaDevices;
    const own = Object.getOwnPropertyDescriptor(media, "getDisplayMedia");
    const original = media.getDisplayMedia.bind(media);
    const previousMargin = target.style.marginLeft;
    let streamRef = null;
    let cropped = 0;
    Object.defineProperty(media, "getDisplayMedia", {
      configurable: true, writable: true,
      value: async (opts) => {
        const stream = await original(opts);
        streamRef = stream;
        target.style.marginLeft = "40px";
        return stream;
      },
    });
    try {
      const result = await window.__pfInspect("#cleanup-target", point, false);
      return {
        result,
        states: streamRef ? streamRef.getTracks().map((track) => track.readyState) : null,
        cropped,
      };
    } finally {
      target.style.marginLeft = previousMargin;
      if (own) Object.defineProperty(media, "getDisplayMedia", own);
      else delete media.getDisplayMedia;
    }
  })()`, { userGesture: true });
  assert.match(promptLayoutProbe.result.error || "", /page changed/i, "layout changes during prompting invalidate capture");
  assert.deepEqual(promptLayoutProbe.states, ["ended"], "stream is stopped after post-prompt layout invalidation");

  // Protected content that appears while the frame is being extracted is
  // rejected after extraction, and the stream/frame are never accepted.
  const extractionProtectedProbe = await evaluate(`(async () => {
    const target = document.getElementById("cleanup-target");
    const rect = target.getBoundingClientRect();
    const point = { x: rect.left + 10, y: rect.top + 10 };
    const originalGrab = ImageCapture.prototype.grabFrame;
    let streamRef = null;
    let grabs = 0;
    const media = navigator.mediaDevices;
    const own = Object.getOwnPropertyDescriptor(media, "getDisplayMedia");
    const original = media.getDisplayMedia.bind(media);
    Object.defineProperty(media, "getDisplayMedia", {
      configurable: true, writable: true,
      value: async (opts) => {
        const stream = await original(opts);
        streamRef = stream;
        return stream;
      },
    });
    ImageCapture.prototype.grabFrame = async function (...args) {
      grabs++;
      const bitmap = await originalGrab.apply(this, args);
      const secret = document.createElement("div");
      secret.id = "extraction-private-region";
      secret.setAttribute("data-pinforth-private", "");
      secret.style.cssText = "position:fixed;inset:0;pointer-events:none;";
      document.body.append(secret);
      return bitmap;
    };
    try {
      const result = await window.__pfInspect("#cleanup-target", point, false);
      return {
        result,
        states: streamRef ? streamRef.getTracks().map((track) => track.readyState) : null,
        grabs,
      };
    } finally {
      document.getElementById("extraction-private-region")?.remove();
      ImageCapture.prototype.grabFrame = originalGrab;
      if (own) Object.defineProperty(media, "getDisplayMedia", own);
      else delete media.getDisplayMedia;
    }
  })()`, { userGesture: true });
  assert.match(extractionProtectedProbe.result.error || "", /private or form content/i, "protected content added during extraction rejects the frame");
  assert.deepEqual(extractionProtectedProbe.states, ["ended"], "stream is stopped after post-extraction protected-content rejection");
  assert.ok(extractionProtectedProbe.grabs >= 1, "a frame was extracted before post-extraction rejection");
  await assertHostCaptureConfigUntouched("after extraction-time protected-content rejection");

  // ----------------------------------------------- fail-closed privacy scanning
  await setViewport(1100, 1400);
  await loadFixture(`
    <section id="private-section"><h3>Visible heading</h3><div data-pinforth-private id="private-area">PRIVATE SECRET</div></section>
    <section id="input-section"><span>Label</span><input id="card-input" value="card" style="display:block;width:160px;height:30px"></section>
    <section id="textarea-section"><textarea style="display:block;width:160px;height:40px">draft</textarea></section>
    <section id="editable-section"><span>Note</span><div contenteditable style="width:160px;height:30px">secret</div></section>
    <div id="masked-wrap" style="width:180px;height:40px"><span id="masked-text" style="-webkit-text-security: disc;display:inline-block;width:120px;height:30px">1234</span></div>
    <section id="open-shadow-section"><div id="open-shadow-host" style="width:180px;height:40px"></div></section>
    <section id="hidden-input-section">
      <span id="public-label">Public label</span>
      <input type="password" style="display:none">
      <div data-pinforth-private style="display:none">Hidden private subtree</div>
      <div data-pinforth-private style="opacity:0;height:8px">Transparent private subtree</div>
    </section>
    <section id="private-contents-section"><div data-pinforth-private style="display:contents"><span id="private-contents-child" style="display:inline-block;width:150px;height:30px;background:#eee">CONTENTS SECRET</span></div></section>
    <section id="private-contents-text-section"><div data-pinforth-private style="display:contents">CONTENTS TEXT SECRET</div></section>
    <section id="private-visibility-section"><div data-pinforth-private style="visibility:hidden"><span style="visibility:visible;display:inline-block;width:150px;height:30px;background:#eee">VISIBLE CHILD SECRET</span></div></section>
    <section id="private-slotted-section"><div id="slotted-host" style="width:180px;height:40px"></div></section>
  `, `
    #private-section, #input-section, #textarea-section, #editable-section, #masked-wrap, #open-shadow-section, #hidden-input-section,
    #private-contents-section, #private-contents-text-section, #private-visibility-section, #private-slotted-section { width: 260px; margin: 12px; padding: 8px; background: #fff; border: 1px solid #ddd; }
    #private-area { width: 180px; height: 30px; background: #eee; }
    #public-label { display: inline-block; font: 700 16px/30px sans-serif; }
  `);
  await evaluate(`(() => {
    const root = document.getElementById("open-shadow-host").attachShadow({ mode: "open" });
    const input = document.createElement("input");
    input.value = "shadow secret";
    input.style.cssText = "display:block;width:160px;height:30px";
    root.append(input);
    return true;
  })()`);
  await evaluate(`(() => {
    const host = document.getElementById("slotted-host");
    const root = host.attachShadow({ mode: "open" });
    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-pinforth-private", "");
    wrapper.style.display = "contents";
    const slot = document.createElement("slot");
    wrapper.append(slot);
    root.append(wrapper);
    const light = document.createElement("span");
    light.textContent = "SLOTTED SECRET";
    light.style.cssText = "display:inline-block;width:150px;height:30px;background:#eee";
    host.append(light);
    return true;
  })()`);
  for (const [selector, expected] of [
    ["#private-section", /private or form content/],
    ["#input-section", /private or form content/],
    ["#textarea-section", /private or form content/],
    ["#editable-section", /private or form content/],
    ["#masked-wrap", /private or form content/],
    ["#open-shadow-section", /private or form content/],
    ["#private-contents-section", /private or form content/],
    ["#private-contents-text-section", /private or form content/],
    ["#private-visibility-section", /private or form content/],
    ["#private-slotted-section", /private or form content/],
  ]) {
    const rect = await rectOf(selector);
    const blocked = await inspect("private-" + selector.slice(1), selector, center(rect));
    assert.match(blocked.error || "", expected, "protected content fails closed for " + selector);
  }
  const hiddenInputRect = await rectOf("#hidden-input-section");
  const hiddenInputShot = await inspect("hidden-input-allowed", "#hidden-input-section", center(hiddenInputRect));
  assert.equal(hiddenInputShot.error, undefined, "display:none and transparent protected content do not block capture");
  assert.ok(await count(hiddenInputRect, "dark") > 10, "visible public label still captures");

  // A compliant ancestor outside the crop must not cause a protected fixed
  // descendant inside the crop to be pruned from the composed-tree scan.
  await loadFixture(`
    <section id="private-offcrop-section"><span>Visible label</span>
      <div data-pinforth-private style="position:absolute;left:-9999px;top:0;width:10px;height:10px">
        <div style="position:fixed;inset:0;pointer-events:none"></div>
      </div>
    </section>
  `, `
    #private-offcrop-section { width: 260px; margin: 12px; padding: 8px; background: #fff; border: 1px solid #ddd; }
  `);
  const offcropRect = await rectOf("#private-offcrop-section");
  const offcropBlocked = await inspect("private-offcrop-fixed", "#private-offcrop-section", center(offcropRect));
  assert.match(offcropBlocked.error || "", /private or form content/i, "protected fixed descendant of an off-crop ancestor blocks capture");

  // Generated content on an off-crop protected element blocks capture only when it could reach the crop.
  await loadFixture(`
    <section id="private-generated-section"><span>Visible label</span>
      <div id="private-generated-offcrop" data-pinforth-private style="position:absolute;left:-9999px;top:0;width:20px;height:20px"></div>
    </section>
  `, `
    #private-generated-section { width: 260px; margin: 12px; padding: 8px; background: #fff; border: 1px solid #ddd; }
    #private-generated-offcrop::before { content: "SECRET"; position: absolute; left: 10020px; top: 10px; width: 60px; height: 20px; background: #eee; }
  `);
  const generatedPrivateRect = await rectOf("#private-generated-section");
  const generatedPrivateBlocked = await inspect("private-generated-pseudo", "#private-generated-section", center(generatedPrivateRect));
  assert.match(generatedPrivateBlocked.error || "", /private or form content/i, "protected generated pseudo content cannot bypass exclusion");

  // An ordinary page: a form with generated content, a clock and a carousel, all away from the crop.
  await loadFixture(`
    <header class="far"><form><i class="icon"></i><button>Search</button></form></header>
    <section id="public-card">Public card</section>
    <form id="signup" class="far">
      <label class="required">Email</label><input>
      <label class="check"><input type="checkbox"> Remember me</label>
      <div class="row"><input></div>
    </form>
    <p id="clock" class="far">0</p>
    <div class="far" style="overflow:hidden;width:300px"><div id="carousel" style="width:900px;height:40px;background:#eee"></div></div>
  `, `
    #public-card { width: 260px; height: 80px; margin: 40px 12px; padding: 8px; background: #93ccff; }
    .far { margin: 40px 12px; }
    .icon::before { content: "\\2315"; }
    .required::after { content: "*"; color: red; }
    .check { position: relative; padding-left: 24px; }
    .check::before { content: ""; position: absolute; left: 0; top: 2px; width: 16px; height: 16px; border: 1px solid #333; transform: translateY(-10%); }
    .row::after { content: ""; display: table; clear: both; }
  `);
  await evaluate(`(() => {
    let tick = 0;
    window.__pfBusy = setInterval(() => {
      tick++;
      document.getElementById("clock").textContent = tick;
      document.getElementById("carousel").style.transform = "translateX(-" + (tick % 600) + "px)";
    }, 1);
  })()`);
  const publicRect = await rectOf("#public-card");
  const publicShot = await inspect("busy-page", "#public-card", center(publicRect));
  assert.equal(publicShot.error, undefined, "a form, clock and carousel elsewhere do not block capture");
  assert.ok(await count(publicRect, "lightBlue") > 3000, "the busy page's card is captured");
  await evaluate(`document.getElementById("public-card").before(document.getElementById("carousel"))`);
  await evaluate(`document.getElementById("carousel").style.cssText += "position:absolute;top:0;height:300px;opacity:.5"`);
  const overlappedShot = await inspect("moving-overlap", "#public-card", center(await rectOf("#public-card")));
  assert.match(overlappedShot.error || "", /page changed/i, "something moving over the area discards the frame");
  await evaluate("clearInterval(window.__pfBusy)");

  // Generated content on a private element, painted over the crop in ways its own box doesn't show.
  const overCrop = "content: 'Balance 1,234,567.89 USD secret'; position: absolute; color: red;";
  for (const [name, attributes, css, script = ""] of [
    ["text wider than its box", "position:absolute;left:180px;top:240px", overCrop + "left:0;top:20px;width:60px;white-space:nowrap"],
    ["text in an empty box", "position:absolute;left:180px;top:240px", overCrop + "left:0;top:20px;width:0;height:0;white-space:nowrap"],
    ["an image larger than its box", "position:absolute;left:180px;top:240px", "content:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='60'/%3E\");position:absolute;left:0;top:20px;width:20px;height:20px"],
    ["a style that doesn't contain it", "will-change:opacity;display:block;margin:500px 0 0 20px", overCrop + "left:330px;top:230px"],
    ["a scrolled container", "display:block;margin-top:600px", overCrop + "left:330px;top:830px", "scroller.scrollTop = 600"],
    ["text pushed out of a flex row", "position:absolute;left:610px;top:240px;width:90px;display:flex;justify-content:flex-end;white-space:nowrap", "content:'Balance 1,234,567.89 USD secret';color:red"],
    ["text taller than its line", "position:absolute;left:320px;top:352px;width:200px;line-height:0;display:block", "content:'SECRET';color:red;font-size:80px"],
    ["large inline text", "position:absolute;left:320px;top:360px;width:200px", "content:'SECRET';color:red;font-size:70px;line-height:0"],
    ["vertical right-to-left text", "position:absolute;left:400px;top:360px;height:40px;writing-mode:vertical-rl;direction:rtl;white-space:nowrap", "content:'Balance 1,234,567.89 USD secret';color:red"],
    ["a turned container", "position:absolute;left:400px;top:20px;width:40px;height:40px;transform:rotate(90deg)", overCrop + "left:230px;top:0"],
  ]) {
    await loadFixture(`<section id="covered">Public</section><div id="scroller"><label id="covering" data-pinforth-private style="${attributes}">L</label><div style="height:2000px"></div></div>`,
      `#covered { position:absolute; left:300px; top:200px; width:300px; height:150px; background:#fff; } ${script ? "#scroller { position:absolute; left:0; top:0; width:900px; height:500px; overflow:auto; }" : ""} #covering::after { ${css} }`);
    if (script) await evaluate(`{ const scroller = document.getElementById("scroller"); ${script}; } true`);
    const covered = await inspect("covered-" + name, "#covered", center(await rectOf("#covered")));
    assert.match(covered.error || "", /private or form content/i, "private generated content is refused: " + name);
  }
  await loadFixture('<section id="covered">Public</section><ol><li data-pinforth-private>Private</li></ol>',
    "#covered { position:absolute; left:300px; top:200px; width:300px; height:150px; background:#fff; } ol { position:absolute; left:610px; top:240px; margin:0; padding:0; } li::marker { content:'SECRET '; }");
  const marked = await inspect("covered-marker", "#covered", center(await rectOf("#covered")));
  assert.match(marked.error || "", /private or form content/i, "a private list item's marker is refused");

  // Common form styles beside the crop stay out of its way.
  for (const [name, html, css] of [
    ["an animated underline", '<div class="styled"><input></div>', ".styled { position:relative; width:200px; } .styled::after { content:''; position:absolute; left:0; right:0; bottom:0; transform:scaleX(0); border-bottom:2px solid; }"],
    ["a scaled floating label", '<label class="styled">Email</label>', ".styled { position:relative; display:block; width:200px; transform:scale(.85) translateY(-8px); } .styled::after { content:'*'; position:absolute; top:0; right:0; }"],
    ["a positioned hint", '<div class="styled"><input></div>', ".styled { position:relative; width:200px; } .styled::after { content:'Use your work email'; position:absolute; left:0; top:100%; }"],
    ["an empty rich-text editor", '<div contenteditable style="width:300px;margin-left:40px"><p class="styled" data-placeholder="Write something about your order…"><br></p></div>', ".styled::before { content:attr(data-placeholder); float:left; height:0; color:#999; }"],
    ["a plain list", '<ul style="list-style:none;padding:0"><li>One</li></ul>', ""],
    ["a wrapped label", '<div style="width:60px"><label class="styled">Work email address</label></div>', ".styled { position:relative; } .styled::after { content:'*'; position:absolute; }"],
    ["a flex row", '<label class="styled">Email</label>', ".styled { display:flex; align-items:center; width:200px; } .styled::after { content:'*'; }"],
  ]) {
    await loadFixture('<section id="beside">Public</section><form style="position:absolute;left:640px;top:220px">' + html + "</form>",
      "#beside { position:absolute; left:300px; top:200px; width:300px; height:150px; background:#fff; } " + css);
    const beside = await inspect("beside-" + name, "#beside", center(await rectOf("#beside")));
    assert.equal(beside.error, undefined, "a form beside the area doesn't block capture: " + name);
  }

  // Chrome leaves out what a parent clips, so the frame is smaller than the element.
  for (const [name, html] of [
    ["cropped card image", '<div style="width:200px;height:100px;overflow:hidden"><img id="clipped" style="width:200px;height:180px;background:#93ccff"></div>'],
    ["carousel slide", '<div style="width:300px;overflow:hidden"><div style="width:900px;display:flex"><div style="width:200px;height:90px"></div><div id="clipped" style="width:200px;height:90px;background:#93ccff">Slide</div></div></div>'],
    ["collapsed text", '<div style="width:300px;max-height:60px;overflow:hidden"><p id="clipped" style="margin:0;height:200px;background:#93ccff">Text</p></div>'],
    ["scrolling pane", '<div style="height:300px;width:500px;overflow:auto"><div style="height:150px"></div><section id="clipped" style="height:300px;background:#93ccff">Card</section></div>'],
    ["clip-path", '<div id="clipped" style="width:200px;height:100px;background:#93ccff;clip-path:inset(0 100px 0 0)">Card</div>'],
  ]) {
    await loadFixture(html);
    const clipped = await inspect("clipped-" + name, "#clipped", center(await rectOf("#clipped")));
    assert.equal(clipped.error, undefined, "an element its parent clips can be captured: " + name);
  }

  // Chrome can't crop to words inside a line, so the reviewer is told straight away.
  await loadFixture('<p>Read the <a id="inline-link" href="#terms">terms and conditions</a> first.</p>');
  const inlineLink = await inspect("inline-link", "#inline-link", center(await rectOf("#inline-link")));
  assert.match(inlineLink.error || "", /in a line of text/i, "inline text is refused with a reason");

  // Large pages finish the safety scan within its budget.
  await loadFixture('<section id="large-target" style="width:260px;height:80px;background:#93ccff">Large page</section><div id="large"></div>');
  await evaluate(`document.getElementById("large").innerHTML = "<div class='row'><span>Cell</span><b>Cell</b></div>".repeat(10000)`);
  const largeShot = await inspect("large-page", "#large-target", center(await rectOf("#large-target")));
  assert.equal(largeShot.error, undefined, "a page with 30,000 elements can be checked in time");

  // Other embedded documents paint pixels the scan can't check, like iframes.
  for (const markup of ['<object data="/iframe-form" type="text/html" class="embed"></object>', '<embed src="/iframe-form" type="text/html" class="embed">']) {
    await loadFixture('<section id="embed-target">Review target ' + markup + '</section>',
      "section { width: 260px; height: 110px; margin: 12px; } .embed { display: block; width: 200px; height: 60px; }");
    const embedShot = await inspect("embedded-document", "#embed-target", center(await rectOf("#embed-target")));
    assert.match(embedShot.error || "", /embedded frame/i, "embedded documents block capture: " + markup);
  }

  // A frame the browser didn't crop shows the whole tab, so it is never kept.
  await loadFixture('<section id="uncropped" style="width:260px;height:80px;background:#93ccff">Card</section>');
  await evaluate(`(() => {
    const proto = window.BrowserCaptureMediaStreamTrack.prototype;
    window.__pfCropTo = proto.cropTo;
    proto.cropTo = async () => {};
  })()`);
  const uncropped = await inspect("uncropped", "#uncropped", center(await rectOf("#uncropped")));
  assert.match(uncropped.error || "", /couldn.t be created/i, "a full-tab frame is refused");
  await evaluate("window.BrowserCaptureMediaStreamTrack.prototype.cropTo = window.__pfCropTo; true");
  await assertHostCaptureConfigUntouched("after privacy checks");

  // --------------------------------------------------------- partial capture
  await setViewport(1000, 600);
  await loadFixture(`<div id="wide-element" style="width:1500px;height:90px;background:#ddeeff;color:#123;font-weight:700;padding:10px">A very wide selected element</div>`);
  const wideRect = await rectOf("#wide-element");
  const wideShot = await inspect("partial-wide-selection", "#wide-element", { x: wideRect.left + 500, y: wideRect.top + 45 }, { save: true });
  assert.equal(wideShot.error, undefined);
  assert.equal(wideShot.partial, true, "element wider than the viewport is flagged partial");
  assert.ok(wideShot.warnings.some((warning) => warning.code === "partial" && /visible page area/i.test(warning.message)), "partial warning explains crop");
  assert.ok(wideShot.width <= 960, "capture remains within the edge limit");
  assert.ok(wideShot.height > 0 && wideShot.width > 100, "partial capture still contains the visible part");

  // --------------------------------------------------------- denied / unsupported / wrong source
  await setViewport(1100, 800);
  await loadFixture(`<section id="capture-target" style="width:260px;height:90px;margin:20px;background:#eef">Capture target</section>`);
  const captureRect = await rectOf("#capture-target");
  const targetPoint = center(captureRect);

  const denied = await evaluate(`(async () => {
    const own = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        setCaptureHandleConfig() { throw new Error("Pinforth must not configure host capture settings"); },
        getDisplayMedia: async () => { throw new DOMException("denied", "NotAllowedError"); },
      },
    });
    try {
      return await window.__pfInspect("#capture-target", ${JSON.stringify(targetPoint)}, false);
    } finally {
      if (own) Object.defineProperty(navigator, "mediaDevices", own);
      else delete navigator.mediaDevices;
    }
  })()`);
  assert.match(denied.error || "", /permission was blocked or cancelled/i, "denied permission is explained");

  const unsupported = await evaluate(`(async () => {
    const own = Object.getOwnPropertyDescriptor(window, "CropTarget");
    Object.defineProperty(window, "CropTarget", { configurable: true, value: undefined });
    let asked = 0;
    const mediaOwn = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    const original = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        setCaptureHandleConfig() { throw new Error("Pinforth must not configure host capture settings"); },
        getDisplayMedia: async (opts) => { asked++; return original(opts); },
      },
    });
    try {
      const result = await window.__pfInspect("#capture-target", ${JSON.stringify(targetPoint)}, false);
      return { result, asked };
    } finally {
      if (own) Object.defineProperty(window, "CropTarget", own);
      else delete window.CropTarget;
      if (mediaOwn) Object.defineProperty(navigator, "mediaDevices", mediaOwn);
      else delete navigator.mediaDevices;
    }
  })()`);
  assert.match(unsupported.result.error || "", /browser with tab region capture/i, "unsupported browsers are explained");
  assert.equal(unsupported.asked, 0, "unsupported browsers are not prompted");

  const wrongSource = await evaluate(`(async () => {
    const own = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    const results = [];
    for (const scenario of [
      { name: "monitor", surface: "monitor", audio: false, tracks: 1 },
      { name: "window", surface: "window", audio: false, tracks: 1 },
      { name: "application", surface: "application", audio: false, tracks: 1 },
      { name: "audio", surface: "browser", audio: true, tracks: 1 },
      { name: "two-video", surface: "browser", audio: false, tracks: 2 },
      { name: "crop-not-allowed", surface: "browser", audio: false, tracks: 1, cropError: "NotAllowedError" },
      { name: "crop-unsupported", surface: "browser", audio: false, tracks: 1, cropError: "NotSupportedError" },
    ]) {
      const stopped = [];
      let cropped = 0, grabbed = 0, handleCalls = 0;
      const track = (kind) => ({
        kind, readyState: "live",
        stop() { stopped.push(kind); },
        getSettings() { return { displaySurface: scenario.surface, width: 800, height: 600 }; },
        cropTo: async () => {
          cropped++;
          if (scenario.cropError) throw new DOMException("Invalid target", scenario.cropError);
        },
      });
      const videoTracks = scenario.tracks === 2 ? [track("video"), track("video")] : [track("video")];
      const audioTracks = scenario.audio ? [track("audio")] : [];
      const stream = {
        getTracks: () => [...videoTracks, ...audioTracks],
        getVideoTracks: () => videoTracks,
        getAudioTracks: () => audioTracks,
      };
      const ImageCaptureStub = class { async grabFrame() { grabbed++; return { width: 10, height: 10, close() {} }; } };
      const ownImageCapture = Object.getOwnPropertyDescriptor(window, "ImageCapture");
      Object.defineProperty(window, "ImageCapture", { configurable: true, value: ImageCaptureStub });
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          setCaptureHandleConfig() { handleCalls++; throw new Error("Pinforth must not configure host capture settings"); },
          getDisplayMedia: async () => stream,
        },
      });
      try {
        const result = await window.__pfInspect("#capture-target", ${JSON.stringify(targetPoint)}, false);
        results.push({ scenario, error: result.error || null, stopped, cropped, grabbed, handleCalls });
      } finally {
        if (ownImageCapture) Object.defineProperty(window, "ImageCapture", ownImageCapture);
        else delete window.ImageCapture;
      }
    }
    if (own) Object.defineProperty(navigator, "mediaDevices", own);
    else delete navigator.mediaDevices;
    return results;
  })()`);
  for (const row of wrongSource) {
    const { scenario } = row;
    const source = JSON.stringify(scenario);
    if (scenario.name === "crop-not-allowed") {
      assert.match(row.error || "", /Choose this browser tab/i, "wrong-tab crop rejection is reported as wrong source: " + source);
    } else if (scenario.name === "crop-unsupported") {
      assert.match(row.error || "", /browser with tab region capture/i, "unsupported crop rejection is explained: " + source);
    } else if (scenario.surface !== "browser") {
      assert.match(row.error || "", /Choose this browser tab/i, "non-browser surface rejected: " + source);
    } else {
      assert.match(row.error || "", /couldn’t be created/i, "extra audio/video tracks rejected: " + source);
    }
    assert.ok(row.stopped.length >= 1, "stream tracks are stopped for " + source);
    assert.equal(row.stopped[0], "video", "video track stopped for " + source);
    assert.equal(row.grabbed, 0, "no frame is grabbed for a rejected source: " + source);
    assert.equal(row.handleCalls, 0, "mock capture never touches host Capture Handle config: " + source);
    const expectedCrops = scenario.name.startsWith("crop-") ? 1 : 0;
    assert.equal(row.cropped, expectedCrops, "cropTo runs at the expected stage for " + source);
  }

  // Cancellation while the permission request is pending still stops late tracks.
  const lateCleanup = await evaluate(`(async () => {
    const own = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    let release;
    let enters;
    let stopped = 0;
    const gate = new Promise((resolve) => { release = resolve; });
    const entered = new Promise((resolve) => { enters = resolve; });
    const track = {
      kind: "video", readyState: "live",
      stop() { stopped++; },
      getSettings() { return { displaySurface: "browser" }; },
      cropTo: async () => {},
    };
    const stream = { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        setCaptureHandleConfig() { throw new Error("Pinforth must not configure host capture settings"); },
        getDisplayMedia: async () => { enters(); await gate; return stream; },
      },
    });
    try {
      const element = document.getElementById("capture-target");
      const controller = new AbortController();
      const pending = window.__pfRender.renderScreenshot(element, ${JSON.stringify(targetPoint)}, controller.signal);
      await entered;
      controller.abort();
      release();
      let error = null;
      try { await pending; } catch (caught) { error = String(caught && caught.message); }
      return { error, stopped };
    } finally {
      if (own) Object.defineProperty(navigator, "mediaDevices", own);
      else delete navigator.mediaDevices;
    }
  })()`);
  assert.match(lateCleanup.error || "", /cancelled/i, "cancelled permission request rejects");
  assert.equal(lateCleanup.stopped, 1, "late-resolving stream is stopped after cancellation");

  // Real wrong-tab capture: launch a second Chromium without the fake media UI
  // so getDisplayMedia returns an actual other-tab browser stream. Only the
  // prefer-current-tab hint is stripped to let the auto-selected other tab be
  // returned; the stream, CropTarget and cropTo rejection are all real browser
  // behavior. The renderer must reject it before extracting any frame.
  let wrongTabProcess;
  let wrongTabDir;
  let wrongTabCdp;
  let wrongTabBrowserCdp;
  try {
    const wrongTabPort = await freePort();
    wrongTabDir = mkdtempSync(join(tmpdir(), "pinforth-widget-wrong-tab-"));
    wrongTabProcess = spawn(browserPath, [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--enable-usermedia-screen-capturing",
      "--auto-select-tab-capture-source-by-title=Other wrong-tab target",
      "--remote-debugging-port=" + wrongTabPort,
      "--user-data-dir=" + wrongTabDir,
      "--window-size=1100,900",
      "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let wrongStderr = "";
    wrongTabProcess.stderr.on("data", (chunk) => { wrongStderr += String(chunk); });
    const wrongVersion = await waitFor(async () => {
      const response = await fetch("http://127.0.0.1:" + wrongTabPort + "/json/version");
      return response.ok ? response.json() : null;
    }, 20000, "wrong-tab Chromium DevTools");
    const wrongPages = await (await fetch("http://127.0.0.1:" + wrongTabPort + "/json/list")).json();
    let wrongPage = wrongPages.find((target) => target.type === "page");
    if (!wrongPage) {
      const created = await fetch("http://127.0.0.1:" + wrongTabPort + "/json/new?about:blank", { method: "PUT" });
      wrongPage = await created.json();
    }
    const wrongSocket = new WebSocket(wrongPage.webSocketDebuggerUrl);
    await new Promise((resolvePromise, reject) => {
      wrongSocket.addEventListener("open", resolvePromise, { once: true });
      wrongSocket.addEventListener("error", () => reject(new Error("Could not connect to wrong-tab Chromium CDP")), { once: true });
    });
    wrongTabCdp = new Cdp(wrongSocket);
    await wrongTabCdp.send("Page.enable");
    await wrongTabCdp.send("Runtime.enable");
    await wrongTabCdp.send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
    await wrongTabCdp.send("Page.navigate", { url: pageOrigin + "/wrong-tab-main" });
    await wrongTabCdp.send("Page.bringToFront");
    const wrongEvaluate = async (expression, { userGesture = false } = {}) => {
      const response = await wrongTabCdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture });
      if (response.exceptionDetails) {
        const description = response.exceptionDetails.exception?.description || response.exceptionDetails.text || "Evaluation failed";
        throw new Error(description);
      }
      return response.result.value;
    };
    await waitFor(async () => {
      try {
        return await wrongEvaluate("document.readyState === 'complete' && Boolean(window.__pfInspect)");
      } catch {
        return false;
      }
    }, 10000, "wrong-tab fixture load");
    await wrongEvaluate(`(() => {
      document.getElementById("fixture").innerHTML = '<section id="wrong-tab-target" style="width:260px;height:90px;margin:20px;background:#eef">Wrong-tab target</section>';
      return true;
    })()`);
    const wrongBrowserSocket = new WebSocket(wrongVersion.webSocketDebuggerUrl);
    await new Promise((resolvePromise, reject) => {
      wrongBrowserSocket.addEventListener("open", resolvePromise, { once: true });
      wrongBrowserSocket.addEventListener("error", () => reject(new Error("Could not connect to wrong-tab browser CDP")), { once: true });
    });
    wrongTabBrowserCdp = new Cdp(wrongBrowserSocket);
    await wrongTabBrowserCdp.send("Target.setDiscoverTargets", { discover: true });
    const createdWrongTab = await wrongTabBrowserCdp.send("Target.createTarget", {
      url: pageOrigin + "/wrong-tab-other", newWindow: false, background: true,
    });
    assert.ok(createdWrongTab.targetId, "other browser tab is created for the wrong-tab capture");
    await wait(700);
    await wrongTabBrowserCdp.send("Target.activateTarget", { targetId: wrongPage.id });
    await wrongTabCdp.send("Page.bringToFront");
    await wait(300);
    const wrongTabProbe = await Promise.race([
      wrongEvaluate(`(async () => {
      const media = navigator.mediaDevices;
      const original = media.getDisplayMedia.bind(media);
      const requested = [];
      let streamRef = null;
      let source = null;
      let grabs = 0;
      const OriginalImageCapture = window.ImageCapture;
      window.ImageCapture = function (track) {
        const capture = new OriginalImageCapture(track);
        const originalGrab = capture.grabFrame.bind(capture);
        capture.grabFrame = async (...args) => { grabs++; return originalGrab(...args); };
        return capture;
      };
      Object.defineProperty(media, "getDisplayMedia", {
        configurable: true, writable: true,
        value: async (opts) => {
          requested.push({ ...opts });
          const { preferCurrentTab, ...rest } = opts || {};
          const stream = await original(rest);
          streamRef = stream;
          const videoTracks = stream.getVideoTracks();
          source = {
            surface: videoTracks[0]?.getSettings?.().displaySurface,
            video: videoTracks.length,
            audio: stream.getAudioTracks().length,
          };
          return stream;
        },
      });
      const target = document.getElementById("wrong-tab-target");
      const rect = target.getBoundingClientRect();
      try {
        const result = await window.__pfInspect("#wrong-tab-target", { x: rect.left + 20, y: rect.top + 20 }, false);
        return {
          result,
          requested,
          grabs,
          source: source ? {
            ...source,
            states: streamRef.getTracks().map((track) => track.readyState),
          } : null,
          handleCalls: window.__pfCaptureHandleCalls ? window.__pfCaptureHandleCalls.length : 0,
          handleReads: window.__pfCaptureHandleReads ? window.__pfCaptureHandleReads.length : 0,
          guard: !!window.__pfHostCaptureGuard,
        };
      } finally {
        window.ImageCapture = OriginalImageCapture;
      }
    })()`, { userGesture: true }),
      wait(10000).then(() => ({ timeout: true })),
    ]);
    assert.ok(!wrongTabProbe.timeout, "wrong-tab capture completes without waiting for a prompt");
    assert.equal(wrongTabProbe.requested.length, 1, "renderer asks for one capture stream");
    assert.equal(wrongTabProbe.requested[0].preferCurrentTab, true, "renderer normally prefers the current tab");
    assert.equal(wrongTabProbe.source?.surface, "browser", "wrong-tab stream is a real browser-tab surface");
    assert.equal(wrongTabProbe.source?.video, 1, "wrong-tab stream has one video track");
    assert.equal(wrongTabProbe.source?.audio, 0, "wrong-tab stream has no audio track");
    assert.match(wrongTabProbe.result.error || "", /Choose this browser tab/i, "real wrong-tab stream is rejected by Region Capture cropTo");
    assert.deepEqual(wrongTabProbe.source?.states, ["ended"], "real wrong-tab track is stopped before any frame extraction");
    assert.equal(wrongTabProbe.grabs, 0, "no frame is extracted from the wrong tab");
    assert.equal(wrongTabProbe.handleCalls, 0, "wrong-tab capture leaves host Capture Handle configuration unchanged");
    assert.equal(wrongTabProbe.handleReads, 0, "wrong-tab capture never reads host Capture Handle state");
    assert.equal(wrongTabProbe.guard, true, "wrong-tab fixture installed the host capture guard");
  } finally {
    try { wrongTabCdp?.close(); } catch { /* ignore */ }
    try { wrongTabBrowserCdp?.close(); } catch { /* ignore */ }
    try { wrongTabProcess?.kill(); } catch { /* ignore */ }
    if (wrongTabDir) {
      try { rmSync(wrongTabDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // -------------------------------------------------------------- mobile layout
  await setViewport(390, 844, { deviceScaleFactor: 2, mobile: true });
  await loadFixture(
    `<div id="mobile-card" style="width:300px;margin:16px;padding:14px;background:#fff;border:1px solid #ccc;font:600 16px/1.4 Arial,sans-serif">Mobile card <div class="bar" style="height:26px;margin-top:8px;background:#1f6fb5"></div></div>`,
  );
  const mobileRect = await rectOf("#mobile-card");
  const mobileShot = await inspect("mobile-capture", "#mobile-card", center(mobileRect), { save: true });
  assert.equal(mobileShot.error, undefined, "mobile viewport capture works");
  near(mobileShot.width, mobileRect.width, 5, "mobile capture width");
  near(mobileShot.height, mobileRect.height, 5, "mobile capture height");
  assert.ok(mobileShot.width <= 960, "mobile capture remains within output edge limit");
  assert.ok(await count(mobileRect, "blue") > 200, "mobile capture contains visible pixels");
  assert.ok(await count(mobileRect, "dark") > 20, "mobile capture contains text pixels");
  await setViewport(1100, 800);

  // ------------------------------------------------------------------ picker
  await setViewport(900, 760);
  await loadFixture(`
    <button id="icon-btn" type="button" class="pick-button">
      <svg id="btn-icon" width="24" height="24" viewBox="0 0 24 24"><rect id="icon-rect" width="24" height="24" fill="#ffd400"/></svg>
      <span id="btn-label">Buy now</span>
    </button>
    <a id="link" href="#" class="pick-link"><span id="link-span">Docs</span></a>
    <svg id="solo-svg" width="80" height="80" class="pick-svg"><circle id="solo-circle" cx="40" cy="40" r="35" fill="#2f8fdf"/></svg>
    <img id="solo-img" width="80" height="80" alt="" class="pick-img" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='80'%3E%3Crect width='80' height='80' fill='%232f8fdb'/%3E%3C/svg%3E">
  `, `
    .pick-button { position: absolute; left: 40px; top: 120px; display: inline-flex; align-items: center; gap: 8px; padding: 12px 20px; background: #1d6f42; color: #fff; border: 0; font-weight: 700; }
    .pick-link { position: absolute; left: 40px; top: 220px; display: inline-block; padding: 12px; background: #ddeeff; }
    .pick-svg { position: absolute; left: 40px; top: 300px; }
    .pick-img { position: absolute; left: 40px; top: 420px; }
  `);
  await evaluate("(() => { const b = document.getElementById('icon-btn'); b.addEventListener('click', () => { window.__siteClicks++; }); return true; })()");

  const pickAt = async (name, targetSelector, expectedId, expectedTag, save = false) => {
    const point = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(targetSelector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await evaluate("window.__pfPickerDone = window.__pfStartPicker(); true");
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
    const hover = await evaluate(`(() => {
      const layer = document.querySelector("#pick-layer");
      const highlight = layer.querySelector(".highlight");
      const label = layer.querySelector(".highlight-label");
      const hr = highlight.getBoundingClientRect();
      return { display: getComputedStyle(highlight).display, label: label.textContent, rect: { left: hr.left, top: hr.top, width: hr.width, height: hr.height } };
    })()`);
    if (save && shotsDir) {
      const shot = await evaluate("document.querySelector('#pick-layer .highlight') ? getComputedStyle(document.querySelector('#pick-layer .highlight')).display : 'none'");
      assert.equal(shot, "block");
      const pageShot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(shotsDir, name.replace(/[^a-z0-9]+/gi, "-") + "-picker.png"), Buffer.from(pageShot.data, "base64"));
    }
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, clickCount: 1, x: point.x, y: point.y });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", buttons: 0, clickCount: 1, x: point.x, y: point.y });
    const picked = await evaluate("window.__pfPickerDone");
    assert.equal(picked.id, expectedId, name + " picks the reportable target");
    assert.equal(picked.tag, expectedTag, name + " tag matches target");
    const resolved = await evaluate(`document.querySelector(${JSON.stringify(picked.selector)}) === document.getElementById(${JSON.stringify(expectedId)})`);
    assert.equal(resolved, true, name + " stored selector resolves to the picked element");
    const targetRect = await rectOf("#" + expectedId);
    assert.equal(hover.display, "block", name + " highlight is visible");
    assert.equal(Math.round(hover.rect.left), Math.round(targetRect.left), name + " highlight left matches target");
    assert.equal(Math.round(hover.rect.top), Math.round(targetRect.top), name + " highlight top matches target");
    assert.equal(Math.round(hover.rect.width), Math.round(targetRect.width), name + " highlight width matches target");
    assert.equal(Math.round(hover.rect.height), Math.round(targetRect.height), name + " highlight height matches target");
    return { hover, picked };
  };

  // Browsers send no click for disabled controls, which are still worth reporting.
  await evaluate(`document.getElementById("fixture").insertAdjacentHTML("beforeend", '<div id="disabled-controls" style="position:absolute;left:400px;top:40px"><button id="disabled-button" disabled><span id="disabled-label">Pay</span></button><br><input id="disabled-input" disabled><br><fieldset disabled><select id="disabled-select"><option>One</option></select></fieldset></div>'); true`);
  await pickAt("disabled button", "#disabled-label", "disabled-button", "button");
  await pickAt("disabled input", "#disabled-input", "disabled-input", "input");
  await pickAt("disabled select", "#disabled-select", "disabled-select", "select");
  await evaluate('document.getElementById("disabled-controls").remove(); true');

  const iconPick = await pickAt("icon inside button", "#icon-rect", "icon-btn", "button", true);
  assert.equal(iconPick.hover.label, "button", "icon hover label names the button");
  const linkPick = await pickAt("span inside link", "#link-span", "link", "a");
  assert.equal(linkPick.hover.label, "a", "link child hover label names the link");
  const svgPick = await pickAt("standalone svg", "#solo-circle", "solo-svg", "svg");
  assert.equal(svgPick.hover.label, "svg", "standalone graphic label");
  const imgPick = await pickAt("standalone image", "#solo-img", "solo-img", "img");
  assert.equal(imgPick.hover.label, "img", "standalone image label");
  assert.equal(await evaluate("window.__siteClicks"), 0, "picking never triggers the website's own click handler");

  // The whole page inside one form, as some sites build it.
  await loadFixture(`<form style="position:absolute;top:120px;left:40px">
    <p id="form-text" style="width:200px;margin:0 0 20px">Checkout</p>
    <input id="form-input" value="private value" style="display:block;margin-bottom:20px">
    <span id="form-error" style="display:block;width:200px;margin-bottom:20px">Required</span>
    <button id="form-submit" type="submit"><span id="form-submit-label">Pay</span></button>
  </form>`);
  await pickAt("text in a page-wide form", "#form-text", "form-text", "p");
  await pickAt("form field", "#form-input", "form-input", "input");
  await pickAt("validation message", "#form-error", "form-error", "span");
  await pickAt("submit button", "#form-submit-label", "form-submit", "button");

  // --------------------------------------------------- release archive check
  const archiveBrowser = await evaluate(`(async () => {
    const manifest = await (await fetch("/widget/releases.json")).json();
    const result = [];
    const sri = async (path) => {
      const bytes = await (await fetch(path)).arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-384", bytes);
      let binary = "";
      for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
      return "sha384-" + btoa(binary);
    };
    const oldRolling = await (await fetch("/widget/v1.js")).text();
    for (const entry of manifest) {
      const coreStatus = (await fetch(entry.path)).status;
      const captureStatus = entry.capture ? (await fetch(entry.capture.path)).status : null;
      const coreIntegrity = await sri(entry.path);
      const captureIntegrity = entry.capture ? await sri(entry.capture.path) : null;
      result.push({ entry, coreStatus, captureStatus, coreIntegrity, captureIntegrity });
    }
    return { manifest, result, oldRolling };
  })()`);
  assert.ok(archiveBrowser.manifest.length >= 2, "manifest keeps both consecutive pinned cores");
  assert.ok(archiveBrowser.manifest.some((entry) => entry.path.endsWith(firstCaptureName) === false && entry.capture?.path.includes(firstCaptureName)), "first release remains pinned with its capture");
  assert.ok(archiveBrowser.manifest.some((entry) => entry.capture?.path.includes(secondCaptureName)), "second release is pinned with its capture");
  for (const row of archiveBrowser.result) {
    assert.equal(row.coreStatus, 200, "old pinned core remains served: " + row.entry.path);
    assert.equal(row.coreIntegrity, row.entry.integrity, "primary core integrity matches manifest");
    assert.equal(row.captureStatus, 200, "old pinned capture remains served");
    assert.equal(row.captureIntegrity, row.entry.capture.integrity, "capture integrity matches manifest");
  }
  const oldRollingCapture = firstCaptureName;
  const oldCaptureFetch = await evaluate(`fetch("/widget/releases/${oldRollingCapture}").then((response) => response.status)`);
  assert.equal(oldCaptureFetch, 200, "previously cached rolling core's capture is still served after the next release");
  assert.ok(readFileSync(join(archivePublicDir, "releases", oldRollingCapture)).length > 0);

  // ------------------------- widget end-to-end with lazy capture script and cleanup
  const session = {
    token: "pf_ws_browser_fixture", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    projectName: "Browser fixture", environment: { name: "Staging", url: pageOrigin },
    roundName: "Review", reviewer: { name: null, email: null },
  };
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "sessionStorage.setItem('pinforth:widget-session', " + JSON.stringify(JSON.stringify(session)) + ");",
  });
  await cdp.send("Page.navigate", { url: pageOrigin + "/selection-fixture" });
  await cdp.send("Page.bringToFront");
  await waitFor(() => evaluate("document.readyState === 'complete'"), 8000, "selection fixture load");
  await assertHostCaptureConfigUntouched("after selection fixture load");
  const shadow = "document.querySelector('[data-pinforth-widget]')?.shadowRoot";
  const clickButton = (label) => evaluate(`Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
  const widgetButtonRect = (label) => evaluate(`(() => {
    const button = Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim() === ${JSON.stringify(label)});
    if (!button) return null;
    button.scrollIntoView({ block: "center" });
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const clickWidgetButton = async (label) => {
    const point = await widgetButtonRect(label);
    assert.ok(point, "widget button present: " + label);
    await clickPoint(point);
  };
  await waitFor(() => evaluate(`Boolean(${shadow}?.querySelector("button"))`), 8000, "built widget mount");
  await clickButton("Feedback");
  await clickButton("Report an issue");
  const clickOriginal = async () => {
    await clickPoint(center(await rectOf("#original")));
  };
  await clickOriginal();
  await waitFor(() => captureRequested, 8000, "lazy capture request in flight");
  await evaluate(`(() => {
    const target = document.getElementById("original");
    const inserted = document.createElement("button");
    inserted.id = "inserted";
    inserted.textContent = "Different button";
    inserted.style.cssText = "display:block;height:85px;width:200px";
    target.before(inserted);
    const title = ${shadow}.querySelector("input[name=title]");
    title.value = "Keep my draft";
    title.dispatchEvent(new Event("input"));
    return true;
  })()`);
  releaseCapture();
  await waitFor(() => evaluate(`Boolean(Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim() === "Capture selected area"))`), 8000, "capture offered after the page shifted");
  assert.equal(await evaluate(`${shadow}.querySelector(".picked > span").textContent`), "button", "the pick survives content inserted above it");
  assert.equal(await evaluate(`${shadow}.querySelector("input[name=title]").value`), "Keep my draft");
  await assertHostCaptureConfigUntouched("after loading the lazy capture script");

  // The screenshot and the position sent with it both follow the element.
  await clickWidgetButton("Capture selected area");
  await waitFor(() => evaluate(`Boolean(${shadow}.querySelector(".image-preview > canvas"))`), 10000, "native screenshot preview");
  const previewProbe = await evaluate(`(() => {
    const canvas = ${shadow}.querySelector(".image-preview > canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let lightBlue = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (Math.abs(data[i] - 147) < 30 && Math.abs(data[i + 1] - 204) < 30 && Math.abs(data[i + 2] - 255) < 25) lightBlue++;
    }
    return {
      width: canvas.width,
      height: canvas.height,
      lightBlue,
      notes: ${shadow}.textContent.includes("Captured from the visible page"),
      oldApproximationCopy: ${shadow}.textContent.includes("Automatic screenshots are visual approximations"),
    };
  })()`);
  assert.ok(previewProbe.width >= 190 && previewProbe.width <= 210, "preview matches selected button width");
  assert.ok(previewProbe.height >= 60 && previewProbe.height <= 70, "preview matches selected button height");
  assert.ok(previewProbe.lightBlue > 3000, "preview shows the selected button's actual blue pixels");
  assert.equal(previewProbe.notes, true, "preview explains it came from visible pixels");
  assert.equal(previewProbe.oldApproximationCopy, false, "old approximation copy is gone");
  await assertHostCaptureConfigUntouched("after widget capture");
  if (shotsDir) {
    const dataUrl = await evaluate(`${shadow}.querySelector(".image-preview > canvas").toDataURL("image/png")`);
    writeFileSync(join(shotsDir, "widget-native-capture-preview.png"), Buffer.from(dataUrl.split(",")[1], "base64"));
  }

  await evaluate(`(() => {
    window.fetch = async (url, request) => {
      if (url.endsWith("/widget/uploads")) {
        window.__pfUploaded = request.body.get("file")?.type === "image/png";
        return Response.json({data:{attachment:{id:"fixture-image"}}}, {status:201});
      }
      if (url.endsWith("/widget/issues")) {
        window.__pfSubmitted = JSON.parse(request.body);
        return Response.json({data:{issue:{number:1}}}, {status:201});
      }
      throw new Error("Unexpected browser fixture request");
    };
  })()`);
  await clickButton("Send");
  const submitted = await waitFor(() => evaluate("window.__pfSubmitted"), 8000, "issue submission after native capture");
  assert.equal(await evaluate("window.__pfUploaded"), true);
  assert.deepEqual(submitted.attachmentIds, ["fixture-image"]);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(submitted.context.selector)})?.id`), "original");
  assert.equal(submitted.context.element.boundingBox.top, (await rectOf("#original")).top);
  assert.equal(submitted.context.viewport.width, await evaluate("innerWidth"));
  await waitFor(() => evaluate(`${shadow}.textContent.includes("Sent as #1")`), 8000, "submission confirmation");
  await assertHostCaptureConfigUntouched("after widget submission");

  // Generated content is now captured as actual visible pixels, not rejected.
  await evaluate(`(() => {
    const style = document.createElement("style");
    style.textContent = '#original { position: relative; } #original::before { content:"Generated label"; position:absolute; inset:0; background:#fff; color:#111; }';
    document.head.append(style);
  })()`);
  await clickButton("Report another");
  await clickOriginal();
  await waitFor(() => evaluate(`Boolean(Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim() === "Capture selected area"))`), 8000, "capture button offered for generated content");
  await clickWidgetButton("Capture selected area");
  await waitFor(() => evaluate(`Boolean(${shadow}.querySelector(".image-preview > canvas"))`), 10000, "generated-content screenshot preview");
  assert.equal(await evaluate(`${shadow}.textContent.includes("Attach a manual screenshot")`), false, "generated labels no longer force a manual fallback");
  await assertHostCaptureConfigUntouched("after retaking widget capture");
  await evaluate(`Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim().startsWith("Remove")).click()`);
  await waitFor(() => evaluate(`!${shadow}.querySelector(".image-preview")`), 4000, "screenshot removed from preview");
  assert.ok(await evaluate(`Boolean(Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim() === "Capture selected area"))`), "capture offered again after removing");
  await assertHostCaptureConfigUntouched("after removing widget capture");

  // Edge's current-tab permission dialog: granting the capture shows a
  // tab-sharing banner that shrinks the page viewport (and can clamp
  // scrolling) while the renderer holds the granted stream. The selection
  // must stay valid, because the element itself never moved.
  {
    const bannerBefore = await evaluate("innerHeight");
    await evaluate(`(() => {
      const media = navigator.mediaDevices;
      const own = Object.getOwnPropertyDescriptor(media, "getDisplayMedia");
      window.__pfBannerRestore = () => {
        if (own) Object.defineProperty(media, "getDisplayMedia", own);
        else delete media.getDisplayMedia;
      };
      const original = media.getDisplayMedia.bind(media);
      Object.defineProperty(media, "getDisplayMedia", {
        configurable: true, writable: true,
        value: async (opts) => {
          const stream = await original(opts);
          window.__pfBannerPending = true;
          await new Promise((resolve) => { window.__pfBannerRelease = resolve; });
          window.__pfBannerPending = false;
          return stream;
        },
      });
      return true;
    })()`);
    await clickWidgetButton("Capture selected area");
    await waitFor(() => evaluate("Boolean(window.__pfBannerPending)"), 8000, "banner probe holds the granted stream");
    await setViewport(1100, 750);
    const bannerDuring = await evaluate("innerHeight");
    assert.notEqual(bannerDuring, bannerBefore, "the permission grant resizes the viewport like the tab-sharing banner");
    await evaluate("window.__pfBannerRelease()");
    await waitFor(() => evaluate(`Boolean(${shadow}.querySelector(".image-preview > canvas"))`), 10000, "capture survives the permission-dialog viewport change");
    assert.equal(
      await evaluate(`${shadow}.textContent.includes("page changed")`),
      false,
      "no stale-selection notice after a browser viewport change",
    );
    assert.equal(await evaluate(`${shadow}.querySelector(".picked > span").textContent`), "button", "the picked element is kept");
    await evaluate("window.__pfBannerRestore(); delete window.__pfBannerRelease; delete window.__pfBannerPending;");
    await setViewport(1100, 800);
    await evaluate(`Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim().startsWith("Remove")).click()`);
    await waitFor(() => evaluate(`!${shadow}.querySelector(".image-preview")`), 4000, "banner-flow screenshot removed");
  }

  // Mobile widget layout and native capture.
  await setViewport(390, 844, { deviceScaleFactor: 2, mobile: true });
  await cdp.send("Page.navigate", { url: pageOrigin + "/selection-fixture" });
  await cdp.send("Page.bringToFront");
  await waitFor(() => evaluate("document.readyState === 'complete'"), 8000, "mobile fixture load");
  await assertHostCaptureConfigUntouched("after mobile fixture load");
  await waitFor(() => evaluate(`Boolean(${shadow}?.querySelector("button"))`), 8000, "mobile widget mount");
  await clickButton("Feedback");
  const mobilePanel = await evaluate(`(() => {
    const panel = ${shadow}.querySelector(".panel");
    const r = panel.getBoundingClientRect();
    return { left: r.left, right: r.right, width: r.width, viewport: innerWidth };
  })()`);
  assert.ok(mobilePanel.left >= 0 && mobilePanel.right <= mobilePanel.viewport + 1, "mobile panel stays in the viewport");
  assert.ok(mobilePanel.width <= mobilePanel.viewport, "mobile panel fits the viewport");
  await clickButton("Report an issue");
  // Keep the page target clear of the top picker banner on the narrow viewport.
  await evaluate(`(() => { document.getElementById("original").style.marginTop = "300px"; return true; })()`);
  await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
  await clickOriginal();
  await waitFor(() => evaluate(`Boolean(Array.from(${shadow}.querySelectorAll("button")).find(b => b.textContent.trim() === "Capture selected area"))`), 8000, "mobile capture button");
  const mobileCaptureRect = await widgetButtonRect("Capture selected area");
  assert.ok(mobileCaptureRect && mobileCaptureRect.x > 0 && mobileCaptureRect.x < 390 && mobileCaptureRect.y > 0 && mobileCaptureRect.y < 844, "mobile capture button is reachable");
  await clickPoint(mobileCaptureRect);
  await waitFor(() => evaluate(`Boolean(${shadow}.querySelector(".image-preview > canvas"))`), 10000, "mobile native screenshot preview");
  const mobilePreview = await evaluate(`(() => {
    const canvas = ${shadow}.querySelector(".image-preview > canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let lightBlue = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (Math.abs(data[i] - 147) < 30 && Math.abs(data[i + 1] - 204) < 30 && Math.abs(data[i + 2] - 255) < 25) lightBlue++;
    }
    return { width: canvas.width, height: canvas.height, lightBlue };
  })()`);
  assert.ok(mobilePreview.width >= 190 && mobilePreview.width <= 210, "mobile preview keeps selected width within bounds");
  assert.ok(mobilePreview.lightBlue > 1000, "mobile capture contains visible button pixels");
  await setViewport(1100, 800);

  console.log("Real-browser regressions passed (Chromium).");
} catch (error) {
  try { cdp?.close(); } catch { /* ignore */ }
  try { browserProcess?.kill(); } catch { /* ignore */ }
  cleanup();
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
} finally {
  cleanup();
}
