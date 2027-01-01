/**
 * The widget's styles, scoped to its shadow root. `:host { all: initial }`
 * stops the website's inherited font and colour from leaking in. Colours are
 * Pinforth's brand tokens, light and dark.
 */
export const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }

/* The website's rules still win on the host element itself, and inherited
   values (letter-spacing, colour, text-transform…) would flow in from it. */
.root {
  all: initial;
  display: block;
  --pf-surface: #FFFFFF;
  --pf-surface-muted: #EEF3ED;
  --pf-foreground: #24352B;
  --pf-muted: #53685A;
  --pf-border: #D9E3D9;
  --pf-border-strong: #859789;
  --pf-accent: #365B47;
  --pf-accent-hover: #294738;
  --pf-accent-foreground: #FFFFFF;
  --pf-danger: #B84A39;
  --pf-success: #2E7D4E;
  font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: var(--pf-foreground);
  -webkit-font-smoothing: antialiased;
}
@media (prefers-color-scheme: dark) {
  .root {
    --pf-surface: #1A241E;
    --pf-surface-muted: #222E27;
    --pf-foreground: #F0F4F1;
    --pf-muted: #9FB3A5;
    --pf-border: #2B3B30;
    --pf-border-strong: #637F6C;
    --pf-accent: #5E9E7A;
    --pf-accent-hover: #53926E;
    --pf-accent-foreground: #0E1611;
    --pf-danger: #E06853;
    --pf-success: #54B07B;
  }
}

/* Popover UA styles reset: these layers place themselves. */
[popover] { inset: auto; margin: 0; padding: 0; border: 0; background: transparent; overflow: visible; color: inherit; }

.dock {
  --pf-left: max(12px, env(safe-area-inset-left, 0px));
  --pf-right: max(12px, env(safe-area-inset-right, 0px));
  --pf-bottom: max(12px, env(safe-area-inset-bottom, 0px));
  --pf-width: calc(100vw - var(--pf-left) - var(--pf-right));
  --pf-panel-height: calc(100vh - var(--pf-obscured, 0px) - var(--pf-bottom) - max(12px, env(safe-area-inset-top, 0px)) - 56px);
  position: fixed; right: var(--pf-right); bottom: calc(var(--pf-bottom) + var(--pf-obscured, 0px)); z-index: 2147483646;
  display: flex; flex-direction: column; align-items: flex-end; gap: 12px;
  max-width: var(--pf-width);
}

.launcher {
  display: inline-flex; align-items: center; gap: 8px; height: 44px; padding: 0 16px;
  border: 0; border-radius: 999px; cursor: pointer;
  background: var(--pf-accent); color: var(--pf-accent-foreground);
  font: 600 14px/1 inherit; font-family: inherit;
  box-shadow: 0 6px 20px rgb(0 0 0 / 0.18);
}
.launcher:hover { background: var(--pf-accent-hover); }
.launcher svg { width: 16px; height: 16px; fill: currentColor; }

.panel {
  width: min(380px, var(--pf-width)); max-height: min(640px, max(0px, var(--pf-panel-height)));
  overflow: auto; overscroll-behavior: contain; overflow-wrap: anywhere;
  background: var(--pf-surface); border: 1px solid var(--pf-border); border-radius: 12px;
  box-shadow: 0 12px 40px rgb(0 0 0 / 0.22); padding: 16px;
}
.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.title { margin: 0; font-size: 15px; font-weight: 600; }
.sub { margin: 2px 0 0; color: var(--pf-muted); font-size: 13px; overflow-wrap: anywhere; }
.note { margin: 12px 0 0; color: var(--pf-muted); font-size: 12px; }
.stack { display: grid; gap: 8px; }
.stack .link { text-align: left; justify-self: start; }

.icon-btn {
  flex: none; display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px;
  border: 0; border-radius: 6px; background: transparent; color: var(--pf-muted); cursor: pointer;
}
.icon-btn:hover { background: var(--pf-surface-muted); color: var(--pf-foreground); }
.icon-btn svg { width: 16px; height: 16px; fill: currentColor; }

.btn {
  display: inline-flex; align-items: center; justify-content: center; width: 100%; min-height: 44px; padding: 0 16px;
  border-radius: 6px; font: 600 14px/1.2 inherit; font-family: inherit; cursor: pointer;
  border: 1px solid var(--pf-border-strong); background: var(--pf-surface); color: var(--pf-foreground);
}
.btn:hover { background: var(--pf-surface-muted); }
.btn.primary { border-color: transparent; background: var(--pf-accent); color: var(--pf-accent-foreground); }
.btn.primary:hover { background: var(--pf-accent-hover); }
.btn:disabled { opacity: 0.6; cursor: not-allowed; }
.row { display: flex; gap: 8px; }
.row > * { flex: 1; }
.gap-top { margin-top: 12px; }

.link {
  min-height: 44px; padding: 0 4px; border: 0; background: none; color: var(--pf-accent); cursor: pointer;
  font: 500 13px/1.4 inherit; font-family: inherit; text-decoration: underline; text-underline-offset: 3px;
}
/* Buttons are inline by default, so stacked links would otherwise share a line. */
.stack > .link { display: block; }

.picked {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px;
  border: 1px dashed var(--pf-border-strong); border-radius: 6px; background: var(--pf-surface-muted); font-size: 13px;
}
.picked span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 4px; }
.req { color: var(--pf-danger); }
input, textarea, select {
  display: block; width: 100%; padding: 8px 10px; border: 1px solid var(--pf-border-strong); border-radius: 6px;
  background: var(--pf-surface); color: var(--pf-foreground); font: 14px/1.4 inherit; font-family: inherit;
}
textarea { resize: vertical; min-height: 88px; }
input[aria-invalid="true"], textarea[aria-invalid="true"] { border-color: var(--pf-danger); }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.err { margin: 4px 0 0; color: var(--pf-danger); font-size: 12px; }
.alert {
  margin: 0; padding: 8px 10px; border: 1px solid var(--pf-danger); border-radius: 6px;
  color: var(--pf-danger); font-size: 13px; background: color-mix(in srgb, var(--pf-danger) 8%, transparent);
}
.ok { color: var(--pf-success); font-weight: 600; }
.label { margin: 0 0 4px; font-size: 13px; font-weight: 500; }
.screenshot-pref { display: flex; align-items: center; gap: 8px; min-height: 44px; margin: 4px 0; cursor: pointer; }
.screenshot-pref input[type="checkbox"] { flex: none; width: 20px; height: 20px; margin: 0; accent-color: var(--pf-accent); }
.screenshot-capture { display: grid; gap: 6px; margin-top: 8px; }
.screenshot-capture .note { margin: 0; }
.image-actions { flex-wrap: wrap; }
.image-field .note { margin-top: 6px; }
.image-field .row { margin-top: 8px; }
.images { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.images li { padding: 6px; border: 1px solid var(--pf-border); border-radius: 6px; }
.images li { display: flex; flex-direction: column; align-items: stretch; gap: 0; }
.images img, .images canvas { display: block; width: 100%; max-height: 40vh; object-fit: contain; border-radius: 4px; background: var(--pf-surface-muted); }
.image-preview summary { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.image-preview .image-thumb { width: 64px; height: 48px; }
.image-preview[open] .image-thumb { visibility: hidden; }
.image-meta { min-width: 0; display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.image-meta .sub, .image-meta .err { margin: 0; font-size: 12px; }
.image-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.image-actions { display: flex; gap: 12px; }
.reports, .comments { list-style: none; margin: 8px 0 0; padding: 0; display: grid; gap: 8px; }
.report {
  display: flex; flex-direction: column; gap: 4px; width: 100%; padding: 10px; text-align: left; cursor: pointer;
  border: 1px solid var(--pf-border); border-radius: 6px; background: var(--pf-surface); color: inherit; font: inherit;
}
.report:hover { background: var(--pf-surface-muted); }
.report-title { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
.report-meta { margin: 4px 0 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; font-size: 12px; }
.report-meta .sub { margin: 0; font-size: 12px; }
.state { font-weight: 600; color: var(--pf-muted); }
.state-fix-being-checked, .state-in-progress { color: var(--pf-accent); }
.state-fixed-and-checked { color: var(--pf-success); }
.badge { padding: 0 6px; border-radius: 999px; background: var(--pf-accent); color: var(--pf-accent-foreground); font-weight: 600; }
.comments li { padding: 8px 10px; border-radius: 6px; background: var(--pf-surface-muted); }
.comments li.mine { background: transparent; border: 1px solid var(--pf-border); }
.comment-head { margin: 0; font-size: 12px; color: var(--pf-muted); }
.comment-head strong { color: var(--pf-foreground); }
.comment-body { margin: 2px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

:focus-visible { outline: 2px solid var(--pf-accent); outline-offset: 2px; }

.highlight {
  position: fixed; z-index: 2147483646; pointer-events: none; border: 2px solid #E8743B; border-radius: 3px;
  background: rgb(232 116 59 / 0.12); transition: all 60ms ease-out; display: none;
}
.highlight-label {
  position: absolute; left: -2px; bottom: 100%; margin-bottom: 4px; max-width: 280px; padding: 2px 6px;
  border-radius: 4px; background: #E8743B; color: #fff; font: 600 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.banner {
  position: fixed; top: max(12px, env(safe-area-inset-top, 0px)); left: 50%; transform: translateX(-50%); z-index: 2147483647;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px;
  width: max-content; max-width: calc(100vw - 2 * max(12px, env(safe-area-inset-left, 0px), env(safe-area-inset-right, 0px))); padding: 8px 8px 8px 14px;
  border-radius: 999px; background: var(--pf-foreground); color: var(--pf-surface); font-size: 13px;
  box-shadow: 0 6px 20px rgb(0 0 0 / 0.2);
}
.banner button {
  min-height: 44px; border: 0; border-radius: 999px; padding: 6px 12px; background: var(--pf-surface); color: var(--pf-foreground);
  font: 600 13px/1 inherit; font-family: inherit; cursor: pointer;
}
.spin {
  display: inline-block; width: 14px; height: 14px; border: 2px solid currentColor; border-right-color: transparent;
  border-radius: 50%; animation: pf-spin 0.7s linear infinite; vertical-align: -2px;
}
@keyframes pf-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation-duration: 2s; } .highlight { transition: none; } }
@media (max-width: 480px) {
  .panel { width: var(--pf-width); padding: 12px; }
  .grid { grid-template-columns: 1fr; }
  .banner { border-radius: 16px; }
  .banner span { flex-basis: 100%; }
  input, textarea, select { font-size: 16px; }
}
`;

/**
 * Attaches the styles. A constructable stylesheet is not subject to the
 * website's `style-src` CSP; a `<style>` tag is the fallback for browsers
 * without `adoptedStyleSheets`.
 */
export function applyStyles(root: ShadowRoot, nonce?: string): boolean {
  try {
    if ("adoptedStyleSheets" in root && typeof CSSStyleSheet === "function") {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
      return true;
    }
  } catch {
    // Fall through to the style tag.
  }
  const style = document.createElement("style");
  if (nonce) style.nonce = nonce;
  style.textContent = CSS;
  root.append(style);
  return Boolean(style.sheet);
}
