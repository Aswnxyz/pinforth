import {
  COMPOSE_MS_MAX,
  releaseImage,
  signOutSession,
  submitIssue,
  uploadImage,
  type ExchangeOutcome,
  type FieldName,
  type IssueContext,
} from "./api";
import { captureContext, describeElement, reportablePageUrl } from "./capture";
import { clearSession, sessionExpired, type WidgetSession } from "./session";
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
const REVIEWER_ENDED_MESSAGE = "You’re no longer signed in to this review. Open your invite email again, or ask the team for a new invite.";
const PAUSED_MESSAGE = "The team has paused reviews on this site. Your message is saved here.";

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
  session: initialSession,
  view: initialView,
}: {
  apiBase: string;
  session: WidgetSession | null;
  view: View;
}): WidgetController {
  const host = document.createElement("div");
  host.setAttribute("data-pinforth-widget", "");
  const shadow = host.attachShadow({ mode: "open" });
  applyStyles(shadow);

  const root = h("div", { className: "root" });
  const dock = h("div", { className: "dock", popover: "manual" });
  root.append(dock);
  shadow.append(root);
  document.body.append(host);
  raise(dock);

  let session = initialSession;
  let view: View = initialView;
  let draft: Draft = { ...EMPTY_DRAFT };
  let picked: { element: Element; label: string } | null = null;
  let context: IssueContext | null = null;
  // `composeMs` is fixed with the id, so a retry sends the same report.
  let mutation: { key: string; id: string; composeMs: number } | null = null;
  // When Feedback was tapped for the report being written.
  let composeStart: number | null = null;
  let picker: Picker | null = null;
  let images: ImageItem[] = [];
  let replyMutation: { key: string; id: string } | null = null;
  // Each read gets a number, so an answer for a screen already left is ignored.
  let readSeq = 0;
  // Updated in place as uploads finish, so a reviewer typing keeps focus.
  let imageBox: HTMLElement | null = null;
  let submitButton: HTMLButtonElement | null = null;
  const titleId = "pf-panel-title";

  const isOwn = (element: Element) => element === host || host.contains(element);

  const uploading = () => images.some((item) => item.status === "uploading");

  function refreshImages() {
    const pending = view.kind === "form" && view.pending;
    imageBox?.replaceChildren(
      imageField({ items: images, disabled: pending, onFiles: addImages, onRemove: (key) => void removeImage(key), onRetry: retryImage }),
    );
    if (submitButton && view.kind === "form" && !pending) {
      submitButton.disabled = uploading();
      submitButton.textContent = uploading() ? "Waiting for images…" : view.retry ? "Try again" : "Send";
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
        key: newId(), file, preview: URL.createObjectURL(file), clientUploadId: newId(),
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
    if (item) URL.revokeObjectURL(item.preview);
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
    for (const item of images) URL.revokeObjectURL(item.preview);
    images = [];
  }

  const hasDraft = () => Boolean(draft.description.trim() || picked || images.length > 0);

  function forgetDraft() {
    draft = { ...EMPTY_DRAFT };
    picked = null;
    context = null;
    mutation = null;
    composeStart = null;
    clearImages();
  }

  /** An invited client's session that stops working: forget it and get out of the way. */
  function endReviewerSession() {
    if (session) clearSession(session.kind);
    session = null;
    picker?.stop();
    picker = null;
    // Only explain when they were doing something; otherwise the button just goes.
    if (view.kind === "collapsed" || view.kind === "picking") {
      clearImages();
      host.remove();
      return;
    }
    clearImages();
    setView({ kind: "ended", title: "You’re signed out of this review", message: REVIEWER_ENDED_MESSAGE });
  }

  function endSession(kind: "ended" | "closed", message: string) {
    if (kind === "ended" && session?.kind === "REVIEWER") return endReviewerSession();
    if (session) clearSession(session.kind);
    session = null;
    clearImages();
    setView({
      kind: "ended",
      title: kind === "ended" ? "Your review session has ended" : "This review has ended",
      message: kind === "ended" ? ENDED_MESSAGE : message,
    });
  }

  function setView(next: View) {
    view = next;
    render();
  }

  function close() {
    picker?.stop();
    picker = null;
    if (!hasDraft()) composeStart = null;
    setView({ kind: "collapsed" });
    queueMicrotask(() => shadow.querySelector<HTMLElement>(".launcher")?.focus());
  }

  function open() {
    if (!session) return;
    if (sessionExpired(session)) {
      if (session.kind === "REVIEWER") return endReviewerSession();
      clearSession(session.kind);
      setView({ kind: "ended", title: "Your review session has ended", message: ENDED_MESSAGE });
      return;
    }
    composeStart ??= Date.now();
    setView(view.kind === "form" ? view : { kind: "home" });
  }

  async function signOut() {
    if (!session) return;
    const { token } = session;
    clearSession(session.kind);
    session = null;
    picker?.stop();
    clearImages();
    host.remove();
    await signOutSession(apiBase, token);
  }

  function openForm() {
    setView({ kind: "form", pending: false, message: null, fields: {}, retry: false });
  }

  function pick() {
    composeStart ??= Date.now();
    setView({ kind: "picking" });
    picker = startPicker({
      layer: root,
      isOwn,
      onPick: (element) => {
        picker = null;
        picked = { element, label: describeElement(element) };
        context = captureContext(element);
        openForm();
      },
      onCancel: () => {
        picker = null;
        setView(picked || draft.description.trim() ? { kind: "form", pending: false, message: null, fields: {}, retry: false } : { kind: "home" });
      },
    });
  }

  function reportWithoutElement() {
    composeStart ??= Date.now();
    picked = null;
    context = captureContext(null);
    openForm();
  }

  async function send() {
    if (!session || view.kind !== "form" || view.pending || uploading()) return;

    const fields = validateDraft(draft);
    if (Object.keys(fields).length > 0) {
      setView({ ...view, fields, message: null });
      return;
    }

    const attachmentIds = images.flatMap((item) => (item.status === "ready" && item.id ? [item.id] : [])).sort();
    const payload = {
      description: draft.description.trim(),
      pageUrl: reportablePageUrl(window.location.href),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    };
    // The API treats a repeated id with identical fields as the same report,
    // so a retry after an unknown outcome reuses it; an edited report doesn't.
    const key = JSON.stringify(payload);
    if (!mutation || mutation.key !== key) {
      const elapsed = composeStart === null ? 0 : Math.round(Date.now() - composeStart);
      mutation = { key, id: newId(), composeMs: Math.min(Math.max(elapsed, 0), COMPOSE_MS_MAX) };
    }

    setView({ ...view, pending: true, message: null, fields: {} });
    const outcome = await submitIssue(apiBase, session.token, {
      ...payload,
      context: { ...(context ?? captureContext(null)), composeMs: mutation.composeMs },
      clientMutationId: mutation.id,
    });

    switch (outcome.status) {
      case "created":
      case "duplicate":
        forgetDraft();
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
        // Nothing was created while paused, so the same id is safe to send again later.
        if (outcome.code === "REVIEW_PAUSED") {
          setView({ kind: "form", pending: false, message: PAUSED_MESSAGE, fields: {}, retry: true });
          return;
        }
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
    const where = session.roundName ?? `${session.projectName} · ${session.environment.name}`;
    const who = session.reviewer.name ?? session.reviewer.email;
    return who ? `${where} · reviewing as ${who}` : where;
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
        return [header(title, null, () => host.remove(), titleId), h("p", { className: "sub" }, body)];
      }

      case "home": {
        const reviewer = session?.kind === "REVIEWER";
        const expires = session && !reviewer ? new Date(session.expiresAt) : null;
        return [
          header("Send feedback", subtitle(), close, titleId),
          h(
            "div",
            { className: "stack" },
            h("button", { type: "button", className: "btn primary", onClick: pick }, "Tap the problem"),
            h("button", { type: "button", className: "link", onClick: reportWithoutElement }, "Report the whole page"),
            h("button", { type: "button", className: "link", onClick: () => void openReports() }, "Your reports"),
          ),
          ...(expires
            ? [h("p", { className: "note" }, `Your review session ends at ${expires.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`)]
            : []),
          ...(reviewer
            ? [
                h("p", { className: "note" }, "You stay signed in on this device."),
                h("button", { type: "button", className: "link gap-top", onClick: () => void signOut() }, "Sign out on this device"),
              ]
            : []),
        ];
      }

      case "form": {
        imageBox = h("div");
        const form = reportForm({
            draft,
            picked: picked?.label ?? null,
            pending: view.pending,
            message: view.message,
            fields: view.fields,
            submitLabel: view.retry ? "Try again" : "Send",
            extra: imageBox,
            onRepick: pick,
            onSubmit: () => void send(),
            onCancel: () => {
              forgetDraft();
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
        return [header(view.title, null, () => host.remove(), titleId), alert(view.message) ?? h("span")];

      default:
        return [];
    }
  }

  function render() {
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

  render();

  return {
    setSession: (next) => {
      session = next;
      render();
    },
    setView,
    destroy: () => {
      picker?.stop();
      clearImages();
      host.remove();
    },
  };
}
