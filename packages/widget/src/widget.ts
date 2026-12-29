import { releaseImage, submitIssue, uploadImage, type ExchangeOutcome, type FieldName, type IssueContext } from "./api";
import { captureContext, describeElement, isReportableElement, reportablePageUrl } from "./capture";
import { clearSession, screenshotEnabled, sessionExpired, storeScreenshotPreference, type WidgetSession } from "./session";
import { SCREENSHOT_NOTICES, type ScreenshotRenderer } from "./screenshot-loader";
import { h, raise } from "./ui/dom";
import { checkImage, holdsSlot, imageField, MAX_IMAGES, namePasted, type ImageItem } from "./ui/images";
import { getReport, hasNewReply, listReports, markSeen, sendReply, type ReportDetail, type ReportList } from "./reports";
import { startPicker, type Picker } from "./ui/picker";
import { reportDetail, reportList, type ReplyState } from "./ui/reports";
import { applyStyles } from "./ui/styles";
import { alert, EMPTY_DRAFT, header, icon, PIN_ICON, reportForm, validateDraft, type Draft } from "./ui/views";

type View =
  | { kind: "collapsed" }
  | { kind: "starting" }
  | { kind: "start-failed"; outcome: Exclude<ExchangeOutcome, { status: "success" }> }
  | { kind: "home" }
  | { kind: "picking" }
  | {
      kind: "form";
      pending: boolean;
      message: string | null;
      fields: Partial<Record<FieldName, string>>;
      /** The last send's outcome is unknown; sending again is safe. */
      retry: boolean;
    }
  | { kind: "sent"; number: number }
  | { kind: "reports"; list: ReportList | null; message: string | null; loadingMore: boolean }
  | { kind: "report"; number: number; detail: ReportDetail | null; message: string | null; loadingMore: boolean; reply: ReplyState }
  | { kind: "ended"; title: string; message: string };

const NO_REPLY: ReplyState = { draft: "", pending: false, message: null, sent: false, retry: false };
const CLOSED_MESSAGE = "The team has closed this review. Thanks for your feedback.";

const ENDED_MESSAGE = "Open your review link again to keep sending feedback.";

type SelectionRect = { top: number; left: number; width: number; height: number };

type ReportAnchor = {
  pageUrl: string;
  context: IssueContext;
  selection?: { element: Element; href: string; rect: SelectionRect; point: { x: number; y: number } };
};

const KNOWN_SCREENSHOT_NOTICES = new Set<string>(Object.values(SCREENSHOT_NOTICES));

function screenshotNoticeFor(error: unknown) {
  return error instanceof Error && KNOWN_SCREENSHOT_NOTICES.has(error.message)
    ? error.message
    : SCREENSHOT_NOTICES.failed;
}

function selectionResolves(anchor: ReportAnchor) {
  const { selection, context } = anchor;
  return Boolean(selection && selection.href === window.location.href && context.selector &&
    isReportableElement(selection.element) && document.querySelector(context.selector) === selection.element);
}

const sameBox = (a: SelectionRect, b: SelectionRect) =>
  Math.abs(a.top - b.top) <= 0.5 && Math.abs(a.left - b.left) <= 0.5 &&
  Math.abs(a.width - b.width) <= 0.5 && Math.abs(a.height - b.height) <= 0.5;

/**
 * Browser chrome changes while a current-tab capture is granted — Edge's
 * tab-sharing banner resizes the viewport, and scroll positions can be
 * clamped — without moving the page. The selection is stale only when the
 * element genuinely moved: its on-screen position and its document position
 * both changed. Viewport size, zoom factor and scroll alone are harmless for
 * an element-anchored capture.
 */
function sameCaptureState(anchor: ReportAnchor, element: Element) {
  if (!selectionResolves(anchor)) return false;
  const pickedRect = anchor.selection?.rect;
  const pickedDocumentBox = anchor.context.element?.boundingBox;
  if (!pickedRect || !pickedDocumentBox) return false;
  const bounds = element.getBoundingClientRect();
  const rect = { top: bounds.top, left: bounds.left, width: bounds.width, height: bounds.height };
  const documentBox = {
    top: rect.top + window.scrollY,
    left: rect.left + window.scrollX,
    width: rect.width,
    height: rect.height,
  };
  return sameBox(pickedRect, rect) || sameBox(pickedDocumentBox, documentBox);
}

const newId = () =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export interface WidgetController {
  setSession: (session: WidgetSession) => void;
  setView: (view: View) => void;
  destroy: () => void;
}

/** Mounts the widget in its own shadow root and runs it. */
export function mountWidget({
  apiBase,
  styleNonce,
  loadScreenshot,
  session: initialSession,
  view: initialView,
}: {
  apiBase: string;
  styleNonce?: string;
  loadScreenshot?: () => Promise<ScreenshotRenderer>;
  session: WidgetSession | null;
  view: View;
}): WidgetController | null {
  const host = document.createElement("div");
  host.setAttribute("data-pinforth-widget", "");
  const shadow = host.attachShadow({ mode: "open" });

  const root = h("div", { className: "root" });
  const dock = h("div", { className: "dock", popover: "manual" });
  root.append(dock);
  shadow.append(root);
  document.body.append(host);
  if (!applyStyles(shadow, styleNonce)) {
    host.remove();
    return null;
  }
  raise(dock);

  const viewport = window.visualViewport;
  function positionDock() {
    if (!viewport) return;
    const obscured = viewport.scale === 1 ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
    dock.style.setProperty("--pf-obscured", obscured + "px");
  }

  let session = initialSession;
  let view: View = initialView;
  let draft: Draft = { ...EMPTY_DRAFT };
  let picked: string | null = null;
  let anchor: ReportAnchor | null = null;
  let collapsedForm: Extract<View, { kind: "form" }> | null = null;
  let mutation: { key: string; id: string } | null = null;
  let picker: Picker | null = null;
  let images: ImageItem[] = [];
  let automatic = loadScreenshot ? screenshotEnabled() : false;
  let captureRenderer: ScreenshotRenderer | null = null;
  let captureLoading = false;
  let captureLoadFailed = false;
  let captureJob: AbortController | null = null;
  let screenshotNotice: string | null = null;
  let alive = true;
  let replyMutation: { key: string; id: string } | null = null;
  // Each read gets a number, so an answer for a screen already left is ignored.
  let readSeq = 0;
  // Updated in place as uploads finish, so a reviewer typing keeps focus.
  let imageBox: HTMLElement | null = null;
  let submitButton: HTMLButtonElement | null = null;
  const titleId = "pf-panel-title";

  const isOwn = (element: Element) => element === host || element.getRootNode() === shadow;

  const updatingImages = () => images.some((item) => item.status === "uploading" || item.status === "removing");

  function screenshotPreference() {
    return h(
      "label", { className: "screenshot-pref" },
      h("input", {
        type: "checkbox", checked: automatic, disabled: view.kind === "form" && view.pending,
        onChange: (event) => {
          automatic = (event.currentTarget as HTMLInputElement).checked;
          storeScreenshotPreference(automatic);
          if (!automatic) {
            stopCapture();
            screenshotNotice = null;
            const existing = images.find((item) => item.automatic);
            if (existing) void removeImage(existing.key);
          } else {
            prepareCapture();
          }
          refreshImages();
        },
      }),
      "Offer a screenshot for the selected element",
    );
  }

  function stopCapture() {
    captureJob?.abort();
    captureJob = null;
  }

  /** Load the integrity-pinned capture script before the reviewer asks to capture. */
  function prepareCapture() {
    if (!loadScreenshot || !automatic || captureRenderer || captureLoading || captureLoadFailed) return;
    captureLoading = true;
    refreshImages();
    void loadScreenshot().then((renderer) => {
      captureLoading = false;
      if (!alive) return;
      captureRenderer = renderer;
      if (view.kind === "form" && anchor?.selection && !sameCaptureState(anchor, anchor.selection.element)) {
        return invalidateSelection();
      }
      refreshImages();
    }).catch(() => {
      captureLoading = false;
      if (!alive) return;
      captureLoadFailed = true;
      if (view.kind === "form" && anchor?.selection) {
        screenshotNotice = SCREENSHOT_NOTICES.loadFailed;
        refreshImages();
      }
    });
  }

  function invalidateSelection() {
    stopCapture();
    picked = null;
    anchor = null;
    screenshotNotice = "The page changed after you picked this element. Pick it again or send a whole-page report.";
    openForm();
    const existing = images.find((item) => item.automatic);
    if (existing) {
      patchImage(existing.key, { canvas: undefined, warnings: undefined });
      void removeImage(existing.key);
    }
  }

  /** Called straight from the capture button's click, preserving user activation. */
  function captureSelectedArea() {
    if (!captureRenderer || !automatic || !loadScreenshot || !session || sessionExpired(session)) return;
    if (view.kind !== "form" || view.pending || captureJob) return;
    const selection = anchor;
    const selected = selection?.selection;
    if (!selection || !selected) return;
    if (!sameCaptureState(selection, selected.element)) return invalidateSelection();
    if (images.some((item) => item.automatic) || images.filter(holdsSlot).length >= MAX_IMAGES) {
      screenshotNotice = "Remove an existing image to make room for a screenshot.";
      refreshImages();
      return;
    }
    screenshotNotice = null;
    void captureSelection(selection, selected.element, selected.point, captureRenderer);
  }

  async function captureSelection(
    selection: ReportAnchor,
    element: Element,
    point: { x: number; y: number },
    renderImage: ScreenshotRenderer,
  ) {
    if (!automatic || !session || sessionExpired(session)) return;
    const job = new AbortController();
    const activeSession = session;
    captureJob = job;
    refreshImages();
    const timer = window.setTimeout(() => {
      if (captureJob === job) {
        if (!sameCaptureState(selection, element)) return invalidateSelection();
        stopCapture();
        screenshotNotice = "The screenshot took too long. You can still send the report or attach an image.";
        refreshImages();
      }
    }, 120000);

    const stillReporting = () => !job.signal.aborted && session === activeSession && !sessionExpired(activeSession) &&
      view.kind === "form" && !view.pending && anchor === selection;
    try {
      // Call the renderer before any await so getDisplayMedia runs inside the click gesture.
      const captureContextAtRender = captureContext(element);
      const resultPromise = renderImage(element, point, job.signal);
      const { blob, preview, warnings } = await resultPromise;
      if (!stillReporting()) return;
      if (!sameCaptureState(selection, element)) return invalidateSelection();
      if (images.filter(holdsSlot).length >= MAX_IMAGES) {
        screenshotNotice = "Remove an existing image to make room for a screenshot.";
        return;
      }
      const file = new File([blob], "Selected-area screenshot.png", { type: "image/png" });
      if (checkImage(file)) throw new Error("Screenshot file is invalid");
      screenshotNotice = null;
      selection.context = captureContextAtRender;
      images = [...images, {
        key: newId(), file, preview: "", canvas: preview, warnings: warnings ? [...warnings] : [],
        clientUploadId: newId(), status: "local", automatic: true, id: null, error: null, retryable: false, sent: false, held: false,
      }];
    } catch (error) {
      if (!stillReporting()) return;
      if (!sameCaptureState(selection, element)) return invalidateSelection();
      screenshotNotice = screenshotNoticeFor(error);
    } finally {
      window.clearTimeout(timer);
      if (captureJob === job) captureJob = null;
      if (view.kind === "form") refreshImages();
    }
  }

  function refreshImages() {
    const pending = view.kind === "form" && view.pending;
    const automaticImage = images.find((item) => item.automatic);
    const canCapture = Boolean(loadScreenshot && picked && automatic && view.kind === "form" && !automaticImage);
    const captureControls: Node[] = [];
    if (captureJob) {
      captureControls.push(h("p", { className: "note", role: "status" }, "Waiting for screenshot… ",
        h("button", { className: "link", type: "button", onClick: () => { stopCapture(); refreshImages(); } }, "Cancel screenshot"),
      ));
    } else if (canCapture && captureRenderer) {
      captureControls.push(h("div", { className: "screenshot-capture" },
        h("button", { type: "button", className: "btn", disabled: pending, onClick: captureSelectedArea }, "Capture selected area"),
        h("p", { className: "note" }, "Your browser will ask you to share this tab. Only the selected element's visible area is captured."),
      ));
    } else if (canCapture && captureLoading) {
      captureControls.push(h("p", { className: "note", role: "status" }, "Preparing screenshot…"));
    }
    imageBox?.replaceChildren(
      ...(screenshotNotice ? [h("p", { className: "note", role: "status" }, screenshotNotice)] : []),
      ...captureControls,
      imageField({
        items: images, disabled: pending, onFiles: addImages,
        onRemove: (key) => void removeImage(key), onRetry: retryImage, onRetake: pick,
      }),
    );
    if (submitButton && view.kind === "form" && !pending) {
      submitButton.disabled = Boolean(captureJob) || updatingImages();
      submitButton.textContent = captureJob ? "Waiting for screenshot…" : updatingImages() ? "Waiting for images…" : view.retry ? "Try again" : "Send";
    }
  }

  function patchImage(key: string, change: Partial<ImageItem>) {
    images = images.map((item) => (item.key === key ? { ...item, ...change } : item));
    refreshImages();
  }

  function addImages(files: File[]) {
    for (const file of files) {
      const problem = checkImage(file) ?? (images.filter(holdsSlot).length >= MAX_IMAGES ? "You can add up to three images." : null);
      const item: ImageItem = {
        key: newId(), file, preview: problem ? "" : URL.createObjectURL(file), clientUploadId: newId(),
        status: problem ? "failed" : "uploading", id: null, error: problem, retryable: false, sent: false, held: false,
      };
      images = [...images, item];
      if (!problem) void uploadOne(item.key);
    }
    refreshImages();
  }

  async function uploadOne(key: string) {
    const item = images.find((row) => row.key === key);
    if (!item || !session) return;
    patchImage(key, { status: "uploading", error: null, sent: true });
    const outcome = await uploadImage(apiBase, session.token, item.file, item.clientUploadId);
    if (!images.some((row) => row.key === key)) return;
    if (outcome.status === "uploaded") return patchImage(key, { status: "ready", id: outcome.id });
    if (outcome.status === "ended") return endSession("ended", outcome.message);
    patchImage(key, { status: "failed", error: outcome.message, retryable: outcome.status === "unavailable" });
  }

  /** Retrying never takes more than the three places adding allows. */
  function retryImage(key: string) {
    if (images.filter((row) => row.key !== key && holdsSlot(row)).length >= MAX_IMAGES) {
      return patchImage(key, { error: "You can add up to three images. Remove one first." });
    }
    void uploadOne(key);
  }

  function dropImage(key: string) {
    const item = images.find((row) => row.key === key);
    if (item?.preview) URL.revokeObjectURL(item.preview);
    images = images.filter((row) => row.key !== key);
    refreshImages();
  }

  /** Releases a sent image on the server first, so its place can be reused. */
  async function removeImage(key: string) {
    const item = images.find((row) => row.key === key);
    if (!item || !session || item.status === "uploading" || item.status === "removing") return;
    if (!item.sent) return dropImage(key);
    patchImage(key, { status: "removing", error: null });
    const outcome = await releaseImage(apiBase, session.token, item.clientUploadId);
    if (!images.some((row) => row.key === key)) return;
    if (outcome.status === "released") return dropImage(key);
    if (outcome.status === "ended") return endSession("ended", outcome.message);
    patchImage(key, { status: "failed", error: outcome.message, retryable: false, held: true });
  }

  /** Forgets every image; held uploads that are never sent expire on their own. */
  function clearImages() {
    stopCapture();
    screenshotNotice = null;
    for (const item of images) if (item.preview) URL.revokeObjectURL(item.preview);
    images = [];
  }

  function endSession(kind: "ended" | "closed", message: string) {
    clearSession();
    session = null;
    clearImages();
    setView({
      kind: "ended",
      title: kind === "ended" ? "Your review session has ended" : "This review has ended",
      message: kind === "ended" ? ENDED_MESSAGE : message,
    });
  }

  function setView(next: View) {
    if (next.kind !== "form") stopCapture();
    view = next;
    render();
  }

  function close() {
    if (view.kind === "form" && view.pending) return;
    collapsedForm = view.kind === "form" ? view : null;
    picker?.stop();
    picker = null;
    setView({ kind: "collapsed" });
    queueMicrotask(() => shadow.querySelector<HTMLElement>(".launcher")?.focus());
  }

  function open() {
    if (!session) return;
    if (sessionExpired(session)) {
      clearSession();
      setView({ kind: "ended", title: "Your review session has ended", message: ENDED_MESSAGE });
      return;
    }
    setView(collapsedForm ?? { kind: "home" });
    collapsedForm = null;
  }

  function openForm() {
    setView({ kind: "form", pending: false, message: null, fields: {}, retry: false });
  }

  function pick() {
    const previous = view;
    setView({ kind: "picking" });
    picker = startPicker({
      layer: root,
      isOwn,
      onPick: (element, point) => {
        picker = null;
        picked = describeElement(element);
        const href = window.location.href;
        const bounds = element.getBoundingClientRect();
        const selection: ReportAnchor = {
          pageUrl: reportablePageUrl(href), context: captureContext(element),
          selection: {
            element, href, point,
            rect: { top: bounds.top, left: bounds.left, width: bounds.width, height: bounds.height },
          },
        };
        anchor = selection;
        if (!selectionResolves(selection)) return invalidateSelection();
        screenshotNotice = null;
        openForm();
        prepareCapture();
        const existing = images.find((item) => item.automatic);
        if (!existing) return;
        const current = view;
        void removeImage(existing.key).then(() => {
          if (view === current && !images.some((item) => item.automatic)) refreshImages();
        });
      },
      onPage: () => {
        picker = null;
        reportWithoutElement();
      },
      onCancel: () => {
        picker = null;
        setView(previous);
      },
    });
  }

  function reportWithoutElement() {
    screenshotNotice = null;
    stopCapture();
    const existing = images.find((item) => item.automatic);
    if (existing) void removeImage(existing.key);
    picked = null;
    anchor = { pageUrl: reportablePageUrl(window.location.href), context: captureContext(null) };
    openForm();
  }

  async function send() {
    if (!session || view.kind !== "form" || view.pending || captureJob || updatingImages()) return;
    if (!mutation && anchor?.selection && !selectionResolves(anchor)) return invalidateSelection();

    const fields = validateDraft(draft);
    if (Object.keys(fields).length > 0) {
      setView({ ...view, fields, message: null });
      return;
    }

    setView({ ...view, pending: true, message: null, fields: {} });
    const submission = view;
    const screenshot = images.find((item) => item.automatic &&
      (item.status === "local" || (item.status === "failed" && !item.held)));
    if (screenshot) {
      await uploadOne(screenshot.key);
      if (view !== submission || !session) return;
      if (!images.some((item) => item.key === screenshot.key && item.status === "ready")) {
        setView({
          kind: "form", pending: false, retry: true, fields: {},
          message: "The screenshot couldn’t be uploaded. Try again or remove it and send the report.",
        });
        return;
      }
    }

    const description = draft.description.trim();
    const attachmentIds = images.flatMap((item) => (item.status === "ready" && item.id ? [item.id] : [])).sort();
    const payload = {
      title: draft.title.trim(),
      ...(description ? { description } : {}),
      type: draft.type,
      priority: draft.priority,
      pageUrl: anchor?.pageUrl ?? reportablePageUrl(window.location.href),
      context: anchor?.context ?? captureContext(null),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    };
    // The API treats a repeated id with identical fields as the same report,
    // so a retry after an unknown outcome reuses it; an edited report doesn't.
    const key = JSON.stringify(payload);
    if (mutation?.key !== key && anchor?.selection && !selectionResolves(anchor)) return invalidateSelection();
    if (!mutation || mutation.key !== key) mutation = { key, id: newId() };

    const outcome = await submitIssue(apiBase, session.token, {
      ...payload,
      clientMutationId: mutation.id,
    });

    switch (outcome.status) {
      case "created":
      case "duplicate":
        draft = { ...EMPTY_DRAFT };
        picked = null;
        anchor = null;
        mutation = null;
        clearImages();
        setView({ kind: "sent", number: outcome.number });
        return;
      case "ended":
      case "closed":
        endSession(outcome.status, outcome.message);
        return;
      case "rejected":
        setView({
          kind: "form",
          pending: false,
          message: outcome.code === "INVALID_ATTACHMENT" ? "An image expired or was already used. Remove it, add it again, then send." : outcome.message,
          fields: outcome.fields ?? {},
          retry: false,
        });
        return;
      case "conflict":
        mutation = null;
        setView({ kind: "form", pending: false, message: outcome.message, fields: {}, retry: false });
        return;
      case "rate-limited":
      case "unavailable":
        setView({
          kind: "form",
          pending: false,
          message: outcome.message,
          fields: {},
          retry: outcome.status === "unavailable",
        });
    }
  }

  function reportView() {
    return view.kind === "report" ? view : null;
  }

  async function openReports(cursor: string | null = null) {
    if (!session) return;
    const seq = ++readSeq;
    const previous = view.kind === "reports" && cursor ? view : null;
    setView(previous ? { ...previous, loadingMore: true, message: null } : { kind: "reports", list: null, message: null, loadingMore: false });
    const outcome = await listReports(apiBase, session.token, cursor);
    const current = view;
    if (seq !== readSeq || current.kind !== "reports") return;
    if (outcome.status === "ended" || outcome.status === "closed") return endSession(outcome.status, CLOSED_MESSAGE);
    if (outcome.status !== "ok") {
      const message = outcome.status === "missing" ? "Your reports couldn’t be loaded. Try again." : outcome.message;
      return setView({ ...current, message, loadingMore: false });
    }
    const list = previous?.list
      ? { ...outcome.data, reports: [...previous.list.reports, ...outcome.data.reports] }
      : outcome.data;
    setView({ kind: "reports", list, message: null, loadingMore: false });
  }

  async function openReport(number: number, cursor: string | null = null) {
    if (!session) return;
    const seq = ++readSeq;
    const previous = cursor ? reportView() : null;
    if (previous) {
      setView({ ...previous, loadingMore: true, message: null });
    } else {
      replyMutation = null;
      setView({ kind: "report", number, detail: null, message: null, loadingMore: false, reply: { ...NO_REPLY } });
    }
    const outcome = await getReport(apiBase, session.token, number, cursor);
    const current = reportView();
    if (seq !== readSeq || !current || current.number !== number) return;
    if (outcome.status === "ended" || outcome.status === "closed") return endSession(outcome.status, CLOSED_MESSAGE);
    if (outcome.status === "missing") {
      return setView({ kind: "reports", list: null, message: "That report is no longer available.", loadingMore: false });
    }
    if (outcome.status !== "ok") return setView({ ...current, message: outcome.message, loadingMore: false });
    const detail = previous?.detail
      ? { ...outcome.data, comments: [...previous.detail.comments, ...outcome.data.comments] }
      : outcome.data;
    markSeen(detail.report);
    setView({ ...current, detail, message: null, loadingMore: false });
  }

  async function reply() {
    const start = reportView();
    if (!session || !start?.detail || start.reply.pending) return;
    const body = start.reply.draft.trim();
    if (!body) return setView({ ...start, reply: { ...start.reply, message: "Write your reply first.", sent: false } });

    const { number } = start;
    // Same text after an unknown outcome reuses the id, so it is never posted twice.
    const key = `${number}|${body}`;
    if (!replyMutation || replyMutation.key !== key) replyMutation = { key, id: newId() };
    setView({ ...start, reply: { ...start.reply, pending: true, message: null, sent: false } });
    const outcome = await sendReply(apiBase, session.token, number, { body, clientMutationId: replyMutation.id });

    const current = reportView();
    if (!current || current.number !== number) return;
    switch (outcome.status) {
      case "sent": {
        replyMutation = null;
        const { detail } = current;
        // Shown in place only when every comment is loaded; otherwise it is on a later page.
        const append = detail && !detail.nextCursor && !detail.comments.some((item) => item.id === outcome.comment.id);
        return setView({
          ...current,
          detail: append
            ? { ...detail, comments: [...detail.comments, outcome.comment], report: { ...detail.report, publicCommentCount: detail.report.publicCommentCount + 1 } }
            : detail,
          reply: { ...NO_REPLY, sent: true },
        });
      }
      case "ended":
      case "closed":
        return endSession(outcome.status, CLOSED_MESSAGE);
      case "missing":
        return setView({ kind: "reports", list: null, message: "That report is no longer available.", loadingMore: false });
      default:
        if (outcome.status === "conflict") replyMutation = null;
        return setView({
          ...current,
          reply: { ...current.reply, pending: false, message: outcome.message, retry: outcome.status === "unavailable" },
        });
    }
  }

  function launcher() {
    const expanded = view.kind !== "collapsed";
    return h(
      "button",
      {
        type: "button",
        className: "launcher",
        "aria-expanded": expanded ? "true" : "false",
        onClick: () => (expanded ? close() : open()),
      },
      icon(PIN_ICON),
      "Feedback",
    );
  }

  function subtitle(): string | null {
    if (!session) return null;
    const who = session.reviewer.name ?? session.reviewer.email;
    return who ? `${session.roundName} · reviewing as ${who}` : session.roundName;
  }

  function panelBody(): Node[] {
    switch (view.kind) {
      case "starting":
        return [h("p", { role: "status" }, h("span", { className: "spin", "aria-hidden": "true" }), " Starting your review…")];

      case "start-failed": {
        const { outcome } = view;
        const title =
          outcome.status === "closed" ? "This review has ended" : outcome.status === "denied" ? "This review link has been used" : "We couldn’t start your review";
        const body =
          outcome.status === "denied"
            ? "Each link opens the review once. Open your review link again from the message you were sent."
            : outcome.message;
        return [header(title, null, destroy, titleId), h("p", { className: "sub" }, body)];
      }

      case "home": {
        const expires = session ? new Date(session.expiresAt) : null;
        return [
          header("Send feedback", subtitle(), close, titleId),
          h(
            "div",
            { className: "stack" },
            h("button", { type: "button", className: "btn primary", onClick: pick }, "Report an issue"),
            h("button", { type: "button", className: "link", onClick: reportWithoutElement }, "Report without selecting an element"),
            h("button", { type: "button", className: "link", onClick: () => void openReports() }, "Your reports"),
          ),
          ...(loadScreenshot ? [screenshotPreference()] : []),
          ...(expires
            ? [h("p", { className: "note" }, `Your review session ends at ${expires.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`)]
            : []),
        ];
      }

      case "form": {
        imageBox = h("div");
        const form = reportForm({
            draft,
            picked,
            pending: view.pending,
            message: view.message,
            fields: view.fields,
            submitLabel: view.retry ? "Try again" : "Send",
            extra: loadScreenshot && picked ? h("div", {}, screenshotPreference(), imageBox) : imageBox,
            onRepick: pick,
            onSubmit: () => void send(),
            onCancel: () => {
              draft = { ...EMPTY_DRAFT };
              picked = null;
              anchor = null;
              mutation = null;
              clearImages();
              setView({ kind: "home" });
            },
          });
        submitButton = form.querySelector<HTMLButtonElement>("button[type=submit]");
        refreshImages();
        return [header("Report an issue", subtitle(), close, titleId), form];
      }

      case "sent":
        return [
          header("Thanks!", subtitle(), close, titleId),
          h("p", { role: "status" }, h("span", { className: "ok" }, `Sent as #${view.number}.`), " The team will see it in Pinforth."),
          h(
            "div",
            { className: "row gap-top" },
            h("button", { type: "button", className: "btn primary", onClick: pick }, "Report another"),
            h("button", { type: "button", className: "btn", onClick: () => void openReports() }, "Your reports"),
          ),
        ];

      case "reports": {
        const current = view;
        return [
          header("Your reports", subtitle(), close, titleId),
          ...reportList({
            list: current.list,
            message: current.message,
            loadingMore: current.loadingMore,
            isNew: hasNewReply,
            onOpen: (number) => void openReport(number),
            onMore: () => void openReports(current.list?.nextCursor ?? null),
            onRetry: () => void openReports(),
            onBack: () => setView({ kind: "home" }),
          }),
        ];
      }

      case "report": {
        const current = view;
        return [
          header(`Report #${current.number}`, subtitle(), close, titleId),
          ...reportDetail({
            detail: current.detail,
            message: current.message,
            loadingMore: current.loadingMore,
            reply: current.reply,
            onMore: () => void openReport(current.number, current.detail?.nextCursor ?? null),
            onRetry: () => void openReport(current.number),
            // Kept without re-rendering, so typing keeps focus.
            onDraft: (text) => {
              const latest = reportView();
              if (latest) latest.reply = { ...latest.reply, draft: text, sent: false };
            },
            onSend: () => void reply(),
            onBack: () => void openReports(),
          }),
        ];
      }

      case "ended":
        return [header(view.title, null, destroy, titleId), alert(view.message) ?? h("span")];

      default:
        return [];
    }
  }

  function render() {
    const previousPanel = dock.querySelector(".panel");
    const scrollTop = previousPanel?.querySelector("form") ? previousPanel.scrollTop : 0;
    dock.replaceChildren();
    if (view.kind === "picking") return;

    if (view.kind !== "collapsed") {
      const panel = h(
        "section",
        { className: "panel", role: "dialog", "aria-labelledby": titleId },
        ...panelBody(),
      );
      // A screenshot pasted anywhere in the report form is added as an image.
      panel.addEventListener("paste", (event) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
        if (view.kind !== "form" || view.pending || files.length === 0) return;
        event.preventDefault();
        addImages(files.map((file) => namePasted(file)));
      });
      panel.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !(view.kind === "form" && view.pending)) {
          event.stopPropagation();
          close();
        }
      });
      dock.append(panel);
      if (view.kind === "form") panel.scrollTop = scrollTop;
      if (view.kind !== "form") {
        queueMicrotask(() =>
          (
            panel.querySelector<HTMLElement>("[data-autofocus]") ??
            panel.querySelector<HTMLElement>("button.btn.primary") ??
            panel.querySelector<HTMLElement>("button")
          )?.focus(),
        );
      }
    }

    // Ended and failed starts can't do anything more on this page.
    if (session && view.kind !== "ended" && view.kind !== "start-failed") dock.append(launcher());
    raise(dock);
  }

  function destroy() {
    alive = false;
    picker?.stop();
    clearImages();
    viewport?.removeEventListener("resize", positionDock);
    viewport?.removeEventListener("scroll", positionDock);
    host.remove();
  }

  try {
    render();
    positionDock();
    viewport?.addEventListener("resize", positionDock);
    viewport?.addEventListener("scroll", positionDock);
  } catch {
    destroy();
    return null;
  }

  return {
    setSession: (next) => {
      session = next;
      render();
    },
    setView,
    destroy,
  };
}
