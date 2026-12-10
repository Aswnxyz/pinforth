"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { notificationKindLabels, notificationKinds } from "@pinforth/shared";
import { FormAlert } from "@/components/ui/form-alert";
import {
  getNotificationSettings,
  updateNotificationSetting,
  type NotificationKind,
  type NotificationSettings,
} from "@/lib/account/notification-settings-api";
import type { LoadState } from "@/lib/issues/issue-loading";
import { useGuardedLoad } from "@/lib/issues/use-guarded-load";

export const EMAIL_NOTIFICATIONS_ID = "email-notifications";

async function loadSettings(): Promise<LoadState<NotificationSettings>> {
  const outcome = await getNotificationSettings();
  if (outcome.status === "success") return { kind: "ready", data: outcome.settings };
  if (outcome.status === "unauthorized") return { kind: "login" };
  return { kind: "unavailable", message: outcome.message };
}

/** One switch per team email. Each change saves on its own and is put back if saving fails. */
export function EmailNotifications({ userId, onLogin }: { userId: string; onLogin: () => void }) {
  // Keyed by the person, so another account signing in on this page reloads.
  const settings = useGuardedLoad(userId, loadSettings);
  const [saving, setSaving] = useState<ReadonlySet<NotificationKind>>(new Set());
  const [message, setMessage] = useState<string | null>(null);
  const section = useRef<HTMLElement>(null);
  const { state } = settings;

  const login = useEffectEvent(onLogin);
  useEffect(() => {
    if (state.kind === "login") login();
  }, [state.kind]);

  // Emails link here; the section only has its switches once settings have loaded.
  const ready = state.kind === "ready";
  useEffect(() => {
    if (ready && window.location.hash === `#${EMAIL_NOTIFICATIONS_ID}`) section.current?.scrollIntoView({ block: "start" });
  }, [ready]);

  async function change(kind: NotificationKind, enabled: boolean) {
    if (saving.has(kind)) return;
    const forKey = settings.key;
    const show = (value: boolean) => settings.update(forKey, (current) => ({ ...current, [kind]: value }));
    setMessage(null);
    show(enabled);
    setSaving((current) => new Set(current).add(kind));
    const outcome = await updateNotificationSetting(kind, enabled, userId);
    setSaving((current) => {
      const next = new Set(current);
      next.delete(kind);
      return next;
    });
    if (outcome.status === "success") return show(outcome.settings[kind]);
    show(!enabled);
    if (outcome.status === "unauthorized") return onLogin();
    setMessage(outcome.status === "actor-changed" ? outcome.message : `Your change wasn’t saved. ${outcome.message}`);
  }

  return (
    <section
      ref={section}
      id={EMAIL_NOTIFICATIONS_ID}
      aria-labelledby={`${EMAIL_NOTIFICATIONS_ID}-title`}
      className="scroll-mt-6 space-y-4 rounded-xl border border-border bg-surface-raised p-6 shadow-xs sm:p-8"
    >
      <div>
        <h2 id={`${EMAIL_NOTIFICATIONS_ID}-title`} className="text-base font-semibold text-foreground">
          Email notifications
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose which client activity Pinforth emails you about. These apply in every workspace you belong to.
        </p>
      </div>

      {message ? <FormAlert>{message}</FormAlert> : null}

      {state.kind === "ready" ? (
        <ul className="divide-y divide-border">
          {notificationKinds.map((kind) => {
            const id = `${EMAIL_NOTIFICATIONS_ID}-${kind}`;
            const busy = saving.has(kind);
            return (
              <li key={kind} className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0">
                <label htmlFor={id} className="text-sm text-foreground">
                  {notificationKindLabels[kind]}
                </label>
                <input
                  id={id}
                  type="checkbox"
                  role="switch"
                  checked={state.data[kind]}
                  disabled={busy}
                  aria-busy={busy}
                  onChange={(event) => void change(kind, event.currentTarget.checked)}
                  className="size-5 shrink-0 accent-accent disabled:opacity-60"
                />
              </li>
            );
          })}
        </ul>
      ) : state.kind === "loading" || state.kind === "login" ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <span aria-hidden="true" className="size-4 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          Loading your email settings…
        </p>
      ) : (
        <div className="space-y-3">
          <FormAlert>{`We couldn’t load your email settings. ${"message" in state ? state.message : ""}`}</FormAlert>
          <button
            type="button"
            onClick={settings.retry}
            className="inline-flex h-10 items-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-semibold text-foreground shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Try again
          </button>
        </div>
      )}
    </section>
  );
}
