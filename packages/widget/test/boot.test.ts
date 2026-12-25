import { afterEach, describe, expect, it, vi } from "vitest";

/** Loading the script: client-experience-v1 FE-3. */

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  delete window.__pinforthWidget;
  document.body.replaceChildren();
});

async function boot() {
  const fetch = vi.fn(async (_url: string) => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  await import("../src/index");
  await flush();
  return fetch;
}

describe("boot", () => {
  it("checks in and stays invisible for an ordinary visitor", async () => {
    const fetch = await boot();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("http://api.test/api/v1/widget/seen");
    expect(document.querySelector("[data-pinforth-widget]")).toBeNull();
  });

  it("brings back an invited client's Feedback button after a reload", async () => {
    localStorage.setItem("pinforth:reviewer-session", JSON.stringify({
      kind: "REVIEWER",
      token: "pf_rs_Qm9vZ2xlU2Vzc2lvblRva2VuMTIzNDU2",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      projectName: "Portal",
      environment: { name: "Staging", url: window.location.origin },
      roundName: null,
      reviewer: { name: "Priya", email: null },
    }));
    await boot();
    const shadow = document.querySelector("[data-pinforth-widget]")?.shadowRoot;
    expect(shadow?.querySelector(".launcher")?.textContent).toContain("Feedback");
    expect(shadow?.querySelector(".panel")).toBeNull();
  });

  it("ignores a device session saved for another site", async () => {
    localStorage.setItem("pinforth:reviewer-session", JSON.stringify({
      kind: "REVIEWER",
      token: "pf_rs_Qm9vZ2xlU2Vzc2lvblRva2VuMTIzNDU2",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      projectName: "Portal",
      environment: { name: "Staging", url: "https://elsewhere.example" },
      roundName: null,
      reviewer: { name: null, email: null },
    }));
    await boot();
    expect(document.querySelector("[data-pinforth-widget]")).toBeNull();
  });
});
