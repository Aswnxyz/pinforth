import { afterEach, describe, expect, it, vi } from "vitest";
import { SEEN_INTERVAL_MS, sendSeen } from "../src/seen";

/** The install check: docs/contracts/client-experience-v1.md D6. */

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("install check", () => {
  it("tells Pinforth once, then waits six hours", () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const start = Date.parse("2026-12-25T09:00:00.000Z");

    sendSeen("http://api.test", "1.2.0", start);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://api.test/api/v1/widget/seen");
    expect(init).toMatchObject({ method: "POST", credentials: "omit", keepalive: true });
    expect(JSON.parse(String(init.body))).toEqual({ version: "1.2.0" });

    sendSeen("http://api.test", "1.2.0", start + SEEN_INTERVAL_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(1);

    sendSeen("http://api.test", "1.2.0", start + SEEN_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("ignores failures and doesn't retry them on the next page", async () => {
    const fetch = vi.fn(async () => Promise.reject(new TypeError("Failed to fetch")));
    vi.stubGlobal("fetch", fetch);
    expect(() => sendSeen("http://api.test", "1.2.0")).not.toThrow();
    await flush();
    sendSeen("http://api.test", "1.2.0");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("still checks in when the browser blocks storage", () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    sendSeen("http://api.test", "1.2.0");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
