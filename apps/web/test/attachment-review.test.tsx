/** @vitest-environment happy-dom */
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachmentTile } from "@/components/attachments/attachment-tile";
import { AttachmentViewer } from "@/components/attachments/attachment-viewer";
import { UploadList } from "@/components/attachments/upload-list";
import { useUploadQueue, type QueueItem } from "@/components/attachments/use-upload-queue";
import type { Attachment, AttachmentDetails, UploadOutcome } from "@/lib/attachments/api";
import { createRefreshCoordinator } from "@/lib/issues/refresh-coordinator";

/** Regression tests for the PR #42 review findings F01–F04. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FILE_ID = "6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aaaa";
const attachment = (over: Partial<Attachment> = {}): Attachment => ({
  id: FILE_ID, projectId: "ec76433c-8aa7-49a9-8cd1-662458b73026", issueId: null, verificationId: null,
  contentType: "image/png", size: 2048, originalFilename: "shot.png", width: 8, height: 6, hasThumbnail: true,
  clientUploadId: "u-1", createdAt: "2026-12-02T10:00:00.000Z", expiresAt: null, ...over,
});
const details = (expiresInMs: number, tag = "a"): AttachmentDetails => ({
  ...attachment(), fileUrl: `http://api/f/${tag}`, thumbnailUrl: `http://api/t/${tag}`,
  linksExpireAt: new Date(Date.now() + expiresInMs).toISOString(),
});
const png = (name = "a.png") => new File([new Uint8Array(4)], name, { type: "image/png" });
const success = (id = FILE_ID): UploadOutcome => ({ status: "success", attachment: attachment({ id }) });

let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  }
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function render(node: React.ReactNode) {
  act(() => {
    root ??= createRoot(container);
    root.render(node);
  });
}

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

type Queue = ReturnType<typeof useUploadQueue>;
type QueueProps = Parameters<typeof useUploadQueue>[0];

/** Renders the queue hook and exposes its latest value. */
function renderQueue(props: QueueProps) {
  const handle: { queue: Queue | null } = { queue: null };
  function Harness(current: QueueProps) {
    handle.queue = useUploadQueue(current);
    return null;
  }
  const rerender = (next: QueueProps) => render(<Harness {...next} />);
  rerender(props);
  return { handle, rerender };
}

describe("F01: file refreshes and issue saves", () => {
  it("holds a refresh back while a save runs, then runs it", () => {
    const refreshes = createRefreshCoordinator();
    refreshes.saveStarted();
    expect(refreshes.begin()).toBeNull();
    expect(refreshes.saveFinished()).toBe(true);
    expect(refreshes.saveFinished()).toBe(false);
  });

  it("never applies a read that started before a save over the save's result", () => {
    const refreshes = createRefreshCoordinator();
    const token = refreshes.begin()!;
    refreshes.saveStarted();
    expect(refreshes.settle(token)).toBe("drop");
    expect(refreshes.saveFinished()).toBe(true);

    const second = refreshes.begin()!;
    refreshes.saveStarted();
    refreshes.saveFinished();
    expect(refreshes.settle(second)).toBe("again");
    expect(refreshes.settle(refreshes.begin()!)).toBe("apply");
  });

  it("applies only the newest of overlapping reads", () => {
    const refreshes = createRefreshCoordinator();
    const first = refreshes.begin()!;
    const second = refreshes.begin()!;
    expect(refreshes.settle(first)).toBe("drop");
    expect(refreshes.settle(second)).toBe("apply");
  });
});

describe("F02: upload queue lifecycle and actor binding", () => {
  it("cancels a waiting automatic retry when the component unmounts", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async (): Promise<UploadOutcome> => ({ status: "retry", message: "busy", code: "UPLOAD_BUSY", afterMs: 5000 }));
    const { handle } = renderQueue({ scope: "actor-a|org|site|1", send, onLogin: vi.fn(), countDone: false });
    act(() => handle.queue!.add([png()], 10));
    await flush();
    expect(send).toHaveBeenCalledTimes(1);

    act(() => root!.unmount());
    root = null;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps each file bound to the account and issue it was chosen under", async () => {
    let finish: (outcome: UploadOutcome) => void = () => {};
    const sendA = vi.fn(() => new Promise<UploadOutcome>((resolve) => { finish = resolve; }));
    const sendB = vi.fn(async () => success());
    const onLogin = vi.fn();
    const { handle, rerender } = renderQueue({ scope: "actor-a|org|site|1", send: sendA, onLogin, countDone: true });
    // Two upload at once; the third waits for a slot.
    act(() => handle.queue!.add([png("1.png"), png("2.png"), png("3.png")], 10));
    await flush();
    expect(sendA).toHaveBeenCalledTimes(2);

    // Same scope, new callback: the waiting file still uses the one it was chosen with.
    rerender({ scope: "actor-a|org|site|1", send: sendB, onLogin, countDone: true });
    await act(async () => { finish(success("6f1a6f8b-7c01-4f4e-9a88-b4a5a0a1aa01")); });
    await flush();
    expect(sendA).toHaveBeenCalledTimes(3);
    expect(sendB).not.toHaveBeenCalled();
  });

  it("drops a file's late answer once the signed-in account changed, and never shows it to the new one", async () => {
    let finish: (outcome: UploadOutcome) => void = () => {};
    const send = vi.fn(() => new Promise<UploadOutcome>((resolve) => { finish = resolve; }));
    const onUploaded = vi.fn();
    const { handle, rerender } = renderQueue({ scope: "actor-a|org|site|1", send, onUploaded, onLogin: vi.fn(), countDone: true });
    act(() => handle.queue!.add([png()], 10));
    await flush();

    rerender({ scope: "actor-b|org|site|1", send, onUploaded, onLogin: vi.fn(), countDone: true });
    expect(handle.queue!.items).toEqual([]);
    await act(async () => { finish(success()); });
    await flush();
    expect(onUploaded).not.toHaveBeenCalled();
    expect(handle.queue!.items).toEqual([]);
  });
});

describe("F03: controls during submission and the retry limit", () => {
  it("doesn't let Retry go past the room adding allows", async () => {
    const send = vi.fn()
      .mockResolvedValueOnce({ status: "retry", message: "offline", code: null, afterMs: 0 })
      .mockResolvedValue(success());
    const { handle } = renderQueue({ scope: "actor|org|site|new", send, onLogin: vi.fn(), countDone: true });
    act(() => handle.queue!.add([png("lost.png")], 2));
    await flush();
    act(() => handle.queue!.add([png("b.png"), png("c.png")], 2));
    await flush();
    const lost = handle.queue!.items.find((item) => item.file.name === "lost.png")!;
    expect(lost.status).toBe("failed");

    act(() => handle.queue!.retry(lost.key, 2));
    await flush();
    const after = handle.queue!.items.find((item) => item.file.name === "lost.png")!;
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/no room/);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("locks Retry and Remove while the form is being sent", () => {
    const item: QueueItem = {
      key: "k", file: png("lost.png"), clientUploadId: "u", status: "failed", progress: 0, attachment: null,
      error: "offline", retryable: true, scope: "s", send: vi.fn(),
    };
    render(<UploadList items={[item]} showDone disabled onRetry={vi.fn()} onRemove={vi.fn()} />);
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Retry lost.png", "Remove lost.png"]);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });
});

describe("F04: signed links in the viewer and thumbnails", () => {
  it("keeps the viewer open after Strict Mode replays the dialog effect and still allows closing it", async () => {
    vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (this: HTMLDialogElement) {
      if (!this.open) return;
      this.removeAttribute("open");
      // Native dialogs queue the event, so it can arrive after showModal() runs again.
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      success: true, data: { attachment: details(300_000) },
    })));
    render(<StrictMode><ul><AttachmentTile orgId="org" projectSlug="site" attachment={attachment()} onLogin={vi.fn()} /></ul></StrictMode>);
    await flush();
    await act(async () => { container.querySelector<HTMLButtonElement>("li > button")!.click(); });

    const dialog = container.querySelector("dialog");
    expect(dialog?.open).toBe(true);
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe("http://api/f/a");

    await act(async () => { dialog!.querySelector("button")!.click(); });
    expect(container.querySelector("dialog")).toBeNull();
  });

  it("renews the download link before it expires while the viewer stays open", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => details(300_000, "b"));
    render(<AttachmentViewer details={{ ...details(30_000, "a"), contentType: "application/pdf", originalFilename: "steps.pdf" }}
      refresh={refresh} onClose={vi.fn()} />);
    const link = () => container.querySelector<HTMLAnchorElement>("a")!;
    expect(link().href).toBe("http://api/f/a");

    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(link().href).toBe("http://api/f/b");
  });

  it("gets a fresh link when Download is clicked after the old one expired", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign } as Location);
    // The viewer also refreshes an expired link on its own when it opens. That
    // read returns nothing here, so only the click can supply the fresh link,
    // however the two are scheduled.
    let clicked = false;
    const refresh = vi.fn(async () => (clicked ? details(300_000, "fresh") : null));
    render(<AttachmentViewer details={{ ...details(-1000, "old"), contentType: "application/pdf" }} refresh={refresh} onClose={vi.fn()} />);
    await flush();
    clicked = true;
    await act(async () => { container.querySelector<HTMLAnchorElement>("a")!.click(); });
    await flush();
    expect(refresh).toHaveBeenCalled();
    expect(assign).toHaveBeenCalledWith("http://api/f/fresh");
  });

  it("retries a failing thumbnail once, then shows the file type instead", async () => {
    const reads: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      reads.push(String(url));
      return new Response(JSON.stringify({ success: true, data: { attachment: details(300_000, `r${reads.length}`) } }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }));
    render(<ul><AttachmentTile orgId="org" projectSlug="site" attachment={attachment()} onLogin={vi.fn()} /></ul>);
    await flush();
    await flush();
    expect(reads).toHaveLength(1);

    for (let attempt = 0; attempt < 3; attempt++) {
      const image = container.querySelector("img");
      if (!image) break;
      await act(async () => { image.dispatchEvent(new Event("error")); });
      await flush();
    }
    expect(reads).toHaveLength(2);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Image");
  });
});
