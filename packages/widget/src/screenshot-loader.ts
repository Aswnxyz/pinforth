export type ScreenshotWarningCode = "partial";

export interface ScreenshotWarning {
  code: ScreenshotWarningCode;
  message: string;
}

export interface Screenshot {
  blob: Blob;
  preview: HTMLCanvasElement;
  warnings?: readonly ScreenshotWarning[];
  partial?: boolean;
}

export type ScreenshotRenderer = (element: Element, point: { x: number; y: number }, signal: AbortSignal) => Promise<Screenshot>;
export type ScreenshotScript = HTMLScriptElement & { pinforthCapture?: ScreenshotRenderer };

/** Reviewer-facing outcomes and limitations of native selected-area capture. */
export const SCREENSHOT_NOTICES = {
  unsupported: "Selected-area screenshots need a browser with tab region capture (such as Chrome or Edge). Attach a manual screenshot instead.",
  insecure: "Selected-area screenshots need a secure HTTPS page. Attach a manual screenshot instead.",
  denied: "Screen capture permission was blocked or cancelled. You can still send the report or attach a manual screenshot.",
  wrongSource: "Choose this browser tab when the browser asks what to share. The selected area wasn’t captured.",
  embeddedFrame: "This area overlaps an embedded frame, so it wasn’t captured. You can still send the report or attach a manual screenshot with private information hidden.",
  protected: "Screenshots aren’t available for form fields or private areas. You can still send the report or attach an image.",
  inline: "Screenshots aren’t available for links or words laid out in a line of text. You can still send the report, pick the area around it, or attach an image.",
  private: "This area contains private or form content, so it wasn’t captured. Attach a manual screenshot with private information hidden.",
  unverified: "Pinforth couldn’t safely check this area for private content, so it wasn’t captured. Try again or attach a manual screenshot with private information hidden.",
  changed: "The page changed while the screenshot was being captured, so it wasn’t kept. Try again or attach a manual screenshot.",
  gone: "The page has changed since you picked this element, so it can’t be captured. You can still send the report, pick it again, or attach an image.",
  unavailable: "The selected area isn’t visible on the page, so it wasn’t captured. Scroll it into view or attach a manual screenshot.",
  failed: "A screenshot couldn’t be created. You can still send the report or attach an image.",
  loadFailed: "Screenshot capture couldn’t be loaded. You can still send the report or attach an image.",
  partialWarning: "Only the part of the selected element inside the visible page area is shown. Attach a manual screenshot if you need the full element.",
} as const;

/** Whether this browser can crop a tab capture to an element (desktop Chromium, on HTTPS). */
export function screenshotSupported(): boolean {
  const { CropTarget, isSecureContext } = window as unknown as { CropTarget?: { fromElement?: unknown }; isSecureContext?: boolean };
  return isSecureContext !== false && typeof navigator.mediaDevices?.getDisplayMedia === "function" &&
    typeof CropTarget?.fromElement === "function";
}

/** Load only from the embed's own directory. The executable bytes are pinned by the core build. */
export function screenshotLoader(embed: HTMLScriptElement): () => Promise<ScreenshotRenderer> {
  let loaded: Promise<ScreenshotRenderer> | undefined;
  return () => loaded ??= new Promise<ScreenshotRenderer>((resolve, reject) => {
    const [filename, integrity] = __PINFORTH_CAPTURE__.split(" ");
    const embedded = new URL(embed.src);
    const directory = new URL(".", embedded).pathname.endsWith("/releases/") ? "./" : "releases/";
    const script: ScreenshotScript = document.createElement("script");
    let timer: number;
    const finish = (renderer?: ScreenshotRenderer) => {
      window.clearTimeout(timer);
      script.remove();
      if (renderer) resolve(renderer);
      else reject(new Error("Screenshot module unavailable"));
    };
    try {
      script.crossOrigin = "anonymous";
      script.integrity = integrity;
      script.referrerPolicy = "no-referrer";
      if (embed.nonce) script.nonce = embed.nonce;
      script.src = new URL(directory + filename, embedded).href;
      script.onload = () => finish(script.pinforthCapture);
      script.onerror = () => finish();
      timer = window.setTimeout(() => finish(), 5000);
      document.head.append(script);
    } catch {
      finish();
    }
  }).catch((error) => {
    loaded = undefined;
    throw error;
  });
}
