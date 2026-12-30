import { afterEach, describe, expect, it, vi } from "vitest";
import { screenshotLoader, screenshotSupported, type ScreenshotScript } from "../src/screenshot-loader";

const filename = "v1-capture-sha256-" + "a".repeat(64) + ".js";
const integrity = "sha384-" + "b".repeat(64);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("browser support", () => {
  it("offers screenshots only where a tab capture can be cropped to an element", () => {
    const supported = { isSecureContext: true, mediaDevices: { getDisplayMedia: vi.fn() } as object | undefined, CropTarget: { fromElement: vi.fn() } as object | undefined };
    const check = (change: Partial<typeof supported>) => {
      const { isSecureContext, mediaDevices, CropTarget } = { ...supported, ...change };
      vi.stubGlobal("isSecureContext", isSecureContext);
      vi.stubGlobal("CropTarget", CropTarget);
      vi.stubGlobal("navigator", { mediaDevices });
      return screenshotSupported();
    };
    expect(check({})).toBe(true);
    expect(check({ CropTarget: undefined })).toBe(false); // Firefox, Safari
    expect(check({ mediaDevices: {} })).toBe(false); // Phones
    expect(check({ mediaDevices: undefined })).toBe(false);
    expect(check({ isSecureContext: false })).toBe(false);
  });
});

describe("lazy screenshot script", () => {
  it.each(["/widget/v1.js", "/widget/releases/v1-sha256-core.js"])(
    "loads the same integrity-protected dependency for %s and keeps the host nonce",
    async (path) => {
      vi.stubGlobal("__PINFORTH_CAPTURE__", filename + " " + integrity);
      const embed = document.createElement("script");
      embed.src = "https://widget.test" + path;
      embed.nonce = "site-nonce";
      const renderer = vi.fn();
      const append = vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
        const script = nodes[0] as ScreenshotScript;
        expect(script.src).toBe("https://widget.test/widget/releases/" + filename);
        expect(script.integrity).toBe(integrity);
        expect(script.crossOrigin).toBe("anonymous");
        expect(script.referrerPolicy).toBe("no-referrer");
        expect(script.nonce).toBe("site-nonce");
        script.pinforthCapture = renderer;
        script.dispatchEvent(new Event("load"));
      });
      const load = screenshotLoader(embed);
      expect(append).not.toHaveBeenCalled();
      expect(await load()).toBe(renderer);
      expect(await load()).toBe(renderer);
      expect(append).toHaveBeenCalledTimes(1);
    },
  );

  it("reports a blocked capture script and permits retrying on a new selection", async () => {
    vi.stubGlobal("__PINFORTH_CAPTURE__", filename + " " + integrity);
    const embed = document.createElement("script");
    embed.src = "https://widget.test/widget/v1.js";
    const append = vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
      (nodes[0] as ScreenshotScript).dispatchEvent(new Event("error"));
    });
    const load = screenshotLoader(embed);
    await expect(load()).rejects.toThrow("Screenshot module unavailable");
    await expect(load()).rejects.toThrow("Screenshot module unavailable");
    expect(append).toHaveBeenCalledTimes(2);
  });
});
