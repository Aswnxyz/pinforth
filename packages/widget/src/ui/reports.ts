import {
  PROGRESS_LABELS,
  PROGRESS_STATES,
  REASON_LABELS,
  REPLY_MAX,
  type Report,
  type ReportComment,
  type ReportDetail,
  type ReportList,
} from "../reports";
import { h, uid } from "./dom";
import { alert } from "./views";

const when = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
};

/** The page's path only; the reviewer knows which site they are on. */
function pagePath(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

function progress(report: Report) {
  const reason = report.progress.reason ? REASON_LABELS[report.progress.reason] : null;
  return h(
    "span",
    { className: `state state-${report.progress.state.toLowerCase().replace(/_/g, "-")}` },
    PROGRESS_LABELS[report.progress.state],
    reason ? ` · ${reason}` : null,
  );
}

function summary(counts: ReportList["counts"]): string {
  return PROGRESS_STATES.filter((state) => counts[state] > 0)
    .map((state) => `${counts[state]} ${PROGRESS_LABELS[state].toLowerCase()}`)
    .join(" · ");
}

const present = <T>(node: T | null): node is T => node !== null;

const spinner = (label: string) =>
  h("p", { role: "status" }, h("span", { className: "spin", "aria-hidden": "true" }), ` ${label}`);

export function reportList({
  list,
  message,
  loadingMore,
  isNew,
  onOpen,
  onMore,
  onRetry,
  onBack,
}: {
  list: ReportList | null;
  message: string | null;
  loadingMore: boolean;
  isNew: (report: Report) => boolean;
  onOpen: (number: number) => void;
  onMore: () => void;
  onRetry: () => void;
  onBack: () => void;
}): Node[] {
  const back = h("button", { type: "button", className: "link", onClick: onBack }, "Back");
  if (!list) {
    return message
      ? [alert(message) ?? h("span"), h("div", { className: "row gap-top" }, h("button", { type: "button", className: "btn primary", onClick: onRetry }, "Try again")), back]
      : [spinner("Loading your reports…")];
  }
  if (list.reports.length === 0) {
    return [h("p", { className: "sub" }, "You haven’t sent any reports in this review yet."), h("div", { className: "gap-top" }, back)];
  }

  const items = list.reports.map((report, index) =>
    h(
      "li",
      {},
      h(
        "button",
        { type: "button", className: "report", onClick: () => onOpen(report.number), "data-autofocus": index === 0 ? true : undefined },
        h("span", { className: "report-title" }, `#${report.number} ${report.title}`),
        h(
          "span",
          { className: "report-meta" },
          progress(report),
          isNew(report) ? h("span", { className: "badge" }, "New reply") : null,
          report.publicCommentCount > 0
            ? h("span", { className: "sub" }, `${report.publicCommentCount} ${report.publicCommentCount === 1 ? "comment" : "comments"}`)
            : null,
        ),
      ),
    ),
  );

  return [
    h("p", { className: "sub" }, summary(list.counts)),
    alert(message),
    h("ul", { className: "reports" }, ...items),
    list.nextCursor
      ? h("button", { type: "button", className: "btn gap-top", onClick: onMore, disabled: loadingMore, "aria-busy": loadingMore ? "true" : undefined },
          loadingMore ? "Loading…" : "Show more")
      : null,
    h("div", { className: "gap-top" }, back),
  ].filter(present);
}

function comment(item: ReportComment) {
  const who = item.author.kind === "YOU" ? "You" : item.author.name?.trim() || "The team";
  return h(
    "li",
    { className: item.author.kind === "YOU" ? "mine" : "" },
    h("p", { className: "comment-head" }, h("strong", {}, who), ` · ${when(item.createdAt)}`, item.editedAt ? " · edited" : null),
    h("p", { className: "comment-body" }, item.body),
  );
}

export interface ReplyState {
  draft: string;
  pending: boolean;
  message: string | null;
  sent: boolean;
  retry: boolean;
}

export function reportDetail({
  detail,
  message,
  loadingMore,
  reply,
  onMore,
  onRetry,
  onDraft,
  onSend,
  onBack,
}: {
  detail: ReportDetail | null;
  message: string | null;
  loadingMore: boolean;
  reply: ReplyState;
  onMore: () => void;
  onRetry: () => void;
  onDraft: (text: string) => void;
  onSend: () => void;
  onBack: () => void;
}): Node[] {
  const back = (autofocus = false) =>
    h("button", { type: "button", className: "link", onClick: onBack, "data-autofocus": autofocus || undefined }, "Back to your reports");
  if (!detail) {
    return message
      ? [alert(message) ?? h("span"), h("div", { className: "row gap-top" }, h("button", { type: "button", className: "btn primary", onClick: onRetry }, "Try again")), back()]
      : [spinner("Loading this report…")];
  }

  const { report, comments } = detail;
  const path = pagePath(report.pageUrl);
  const textId = uid("reply");
  // After a send, focus stays in the reply box rather than jumping to the top.
  const afterSend = reply.sent || reply.message !== null;
  const text = h("textarea", {
    id: textId, name: "reply", maxlength: REPLY_MAX, placeholder: "Answer a question or add detail",
    disabled: reply.pending, "data-autofocus": afterSend || undefined,
  });
  text.value = reply.draft;
  text.addEventListener("input", () => onDraft(text.value));

  const form = h(
    "form",
    { className: "stack gap-top", novalidate: true },
    h("label", { for: textId }, "Reply to the team"),
    text,
    alert(reply.message),
    reply.sent ? h("p", { role: "status", className: "ok" }, "Reply sent.") : null,
    h(
      "button",
      { type: "submit", className: "btn primary", disabled: reply.pending, "aria-busy": reply.pending ? "true" : undefined },
      reply.pending ? h("span", { className: "spin", "aria-hidden": "true" }) : null,
      reply.pending ? " Sending…" : reply.retry ? "Try again" : "Send reply",
    ),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    onSend();
  });

  return [
    h("p", { className: "report-title" }, `#${report.number} ${report.title}`),
    h("p", { className: "report-meta" }, progress(report), path ? h("span", { className: "sub" }, path) : null),
    h("p", { className: "note" }, `Sent ${when(report.createdAt)}`),
    alert(message),
    comments.length === 0
      ? h("p", { className: "sub gap-top" }, "No replies yet. The team’s public comments appear here.")
      : h("ol", { className: "comments", "aria-label": "Comments" }, ...comments.map(comment)),
    detail.nextCursor
      ? h("button", { type: "button", className: "btn gap-top", onClick: onMore, disabled: loadingMore, "aria-busy": loadingMore ? "true" : undefined },
          loadingMore ? "Loading…" : "Show later comments")
      : null,
    form,
    h("div", { className: "gap-top" }, back(!afterSend)),
  ].filter(present);
}
