import { connect } from "node:net";
import nodemailer from "nodemailer";
import { env } from "../config/env.js";

// Tests read sent mail from here instead of talking to SMTP.
// Each message: { to, subject, text, html }.
export const testOutbox = [];

const smtpOptions = {
  host: env.SMTP_HOST,
  port: env.SMTP_PORT,
  secure: env.SMTP_SECURE,
  ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } } : {}),
};
const transport = env.NODE_ENV === "test" ? null : nodemailer.createTransport(smtpOptions);

export async function sendMail(message, { signal } = {}) {
  signal?.throwIfAborted();
  if (!transport) {
    testOutbox.push(message);
    return;
  }

  // Bounded sends own an abortable socket. Nodemailer still negotiates TLS
  // and handles SMTP, including when using a preconnected socket.
  const mailTransport = signal ? nodemailer.createTransport({
    ...smtpOptions,
    getSocket({ host, port }, callback) {
      const socket = connect({ host, port, signal });
      socket.once("error", callback);
      socket.once("connect", () => {
        socket.off("error", callback);
        callback(null, { connection: socket });
      });
    },
  }) : transport;

  await mailTransport.sendMail({ from: env.MAIL_FROM, ...message });
}

export const MAIL_SEND_TIMEOUT_SECONDS = 10;

export async function sendMailWithDeadline(message, send = sendMail, cancellation) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(), { name: "TimeoutError", code: "ETIMEDOUT" });
      reject(error);
      controller.abort(error);
    }, MAIL_SEND_TIMEOUT_SECONDS * 1000);
  });
  try {
    const signal = cancellation ? AbortSignal.any([controller.signal, cancellation]) : controller.signal;
    signal.throwIfAborted();
    await Promise.race([send(message, { signal }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const pending = new Set();

export function trackPendingMail(promise) {
  const job = promise.finally(() => pending.delete(job));
  pending.add(job);
}

// Sends without making the caller wait, so a response doesn't take longer when
// an email is sent (which would reveal whether an account exists).
export function sendMailInBackground(message) {
  trackPendingMail(sendMail(message)
    .catch((error) => {
      console.error(`Failed to send "${message.subject}" email`, error);
    }));
}

// Lets tests wait for background sends to finish.
export async function waitForPendingMail() {
  await Promise.all(pending);
}

const escapeHtml = (value) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const emailDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function formatEmailDate(value) {
  const date = typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? new Date(value) : value;
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return "Unknown date";
  const { day, month, year, hour, minute } = Object.fromEntries(
    emailDateFormatter.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return `${day} ${month} ${year}, ${hour}:${minute} UTC`;
}

// Minimal shared layout; user-supplied text is always escaped.
// opts: { greetingName?, paragraphs: string[], links?, action?, footer? }
// Links and the primary action are { label, url } pairs.
export function renderEmail(opts) {
  const greeting = `Hi${opts.greetingName ? ` ${opts.greetingName}` : ""},`;
  const links = opts.links ?? [];

  const text = [
    greeting,
    "",
    ...opts.paragraphs.flatMap((p) => [p, ""]),
    ...(links.length ? [...links.map(({ label, url }) => `${label}: ${url}`), ""] : []),
    ...(opts.action ? [`${opts.action.label}: ${opts.action.url}`, ""] : []),
    ...(opts.footer ? [opts.footer, ""] : []),
    "— Pinforth",
  ].join("\n");

  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#1f2937">
<p>${escapeHtml(greeting)}</p>
${opts.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n")}
${links.length ? `<ul>${links.map(({ label, url }) => `<li><a href="${escapeHtml(url)}">${escapeHtml(label)}</a></li>`).join("")}</ul>` : ""}
${
  opts.action
    ? `<p><a href="${escapeHtml(opts.action.url)}" style="display:inline-block;padding:10px 16px;background:#111827;color:#fff;border-radius:6px;text-decoration:none">${escapeHtml(opts.action.label)}</a></p>
<p style="font-size:13px;color:#6b7280">Or paste this link into your browser:<br>${escapeHtml(opts.action.url)}</p>`
    : ""
}
${opts.footer ? `<p>${escapeHtml(opts.footer)}</p>` : ""}
<p>— Pinforth</p>
</body></html>`;

  return { text, html };
}
