# Pinforth feedback widget

## Install on a review website

Place one widget script early in the `<head>`, before any router that reads or rewrites the URL fragment. Use a classic script without `async`, `defer`, or `type="module"`. The widget reads and removes the one-time handoff synchronously and preserves the rest of the fragment.

### Standard installation

```html
<script src="https://app.example.com/widget/v1.js" referrerpolicy="no-referrer"></script>
```

Replace `https://app.example.com` with your Pinforth web origin. This URL receives widget updates automatically. Existing `/widget/v1.js` tags continue to work.

### Integrity-pinned installation

Use the `path` and `integrity` values from `/widget/releases.json` on the same Pinforth web origin. Replace the placeholders with the full path and exact hash from one published entry.

```html
<script src="https://app.example.com/widget/releases/v1-sha256-HEX_FROM_RELEASE_ENTRY.js"
  integrity="sha384-BASE64_FROM_RELEASE_ENTRY"
  crossorigin="anonymous" referrerpolicy="no-referrer"></script>
```

Copy the full `path` from the manifest after your web origin. Update the path and integrity together to upgrade. The browser checks the script bytes before executing the pinned copy. A missing manifest entry means that version has yet to be published.

## Widget security and privacy

- An ordinary visitor downloads the script but sees no widget and generates no widget API, analytics, or install-check requests. The static script request is subject to the web host's ordinary request logging. The snippets omit the page referrer.
- An invited reviewer exchanges a one-time handoff on the configured environment origin. The scoped bearer token is held in memory and the widget's own tab-scoped session storage. API requests omit cookies and referrers. The invite grants access to the Pinforth review. The staging website manages its own authentication.
- A report includes the reviewer's title, description, type, priority, and optional attached images. The widget automatically includes the page origin and path, viewport and pixel ratio, scroll position, browser metadata (user agent, language and platform), and capture time. Query strings, fragments and URL userinfo are removed. A selected public element adds its structural CSS locator, a generic tag label and its page coordinates.
- The automatic report fields contain no page text or HTML. During an authorized review, deliberately picking an element and choosing to capture can include visible page text in the screenshot's pixels. The capture script does not read form values, host cookies or storage, or serialize the DOM. The widget does not monitor console messages or record network traffic. The API accepts legacy payloads but strips old DOM labels, attributes and nonstructural locators before storing new reports. Existing historical records remain in the agency's issue history.
- Add `data-pinforth-private` to a region, such as `<section data-pinforth-private>`, to exclude it and its whole marked subtree from element picking and automatic selected-area capture. Marked protection follows composed content through open shadow roots, slotted nodes, `display: contents` wrappers, and positioned or fixed descendants even when an ancestor lies outside the crop. Form, editable and text-security regions are also excluded. Reviewers can choose **Report without selecting an element**. If a page path contains private identifiers or credentials, put `data-pinforth-private` on `<html>` or `<body>` so whole-page reports use the origin alone.
- Manually added or pasted images upload when added. The selected-area screenshot stays local until Send, and it shares the three-image limit. Check the preview and written feedback before sharing. Privacy markers cannot mask pixels in an image attached by hand.

### Selected-area screenshots

Use **Report an issue** and select a page element. Pinforth offers **Capture selected area**; an explicit click opens the browser's share prompt, and the reviewer must choose the current browser tab. The browser initially grants a tab capture stream; Pinforth asks browser Region Capture to crop that stream to the selected element, extracts only one successfully cropped frame, and stops the stream immediately. No audio, recording, full-tab frame, stream upload or continuous recording is requested or created. The widget hides its own controls for that frame and adds an outline around the captured element. Open the preview in the form, remove it, or choose **Retake** and select again. The option to turn screenshot offers off is available before picking and in the selected-element form. The preference stays in the current tab when the browser allows it. **Report without selecting an element** leaves capture off for that report. If capture fails, is denied, or is unsupported, send the report as usual or attach an image.

Capture uses `getDisplayMedia` with browser Region Capture (`CropTarget.fromElement` and `track.cropTo`) and requires a secure context and a desktop Chromium browser with tab region capture, such as current Chrome or Edge. Pinforth does not construct or reconstruct a screenshot from DOM content. The page never prompts without the reviewer's click. Pinforth rejects monitors, windows, applications, non-current-tab sources where Region Capture cannot target the current document, audio tracks and additional video tracks, and validates all of this before cropping and before extracting any frame. Wrong-tab capture is rejected by native Region Capture (`cropTo` rejects a current-document target) rather than by Capture Handle inspection. Pinforth never reads, configures or resets the host page's Capture Handle settings. Browsers without these APIs show an explanation.

The screenshot contains the actual visible pixels of the selected element, including images, SVG icons, CSS effects and opaque overlays. Pinforth refuses capture if protected content that could intersect the selection is detectable: an element with `data-pinforth-private` and its whole marked subtree, a form control, editable content, a `-webkit-text-security` field or another reportable restriction. Protection follows the composed tree through DOM children, open shadow roots, slots, `display: contents` wrappers, and positioned or fixed descendants of off-crop ancestors; it is not pruned merely because a parent's box misses the crop. Generated `::before`/`::after` content on a protected element also fails closed because its geometry cannot be excluded reliably. Pinforth revalidates before prompting, after permission resolves and the widget is hidden, before cropping, before each frame extraction attempt, and after extraction/stream stop before accepting the image. If layout or relevant protected content changes, the frame is discarded and the reviewer is asked to retry or use a manual screenshot. If the safety scan cannot finish within its node/time budget, capture is refused rather than assumed safe. It never falls back to an approximate DOM drawing or a masked placeholder. Closed shadow roots cannot be inspected by page script, so Pinforth captures only their visible rendered result and never reads hidden DOM or reconstructs hidden text. A visible sensitive control inside a closed shadow root cannot be detected automatically; review the preview before sending or attach a manual screenshot. Mark sensitive regions outside forms before review.

If the selected element or its layout changes while preparing or extracting the screenshot, the widget discards the capture and clears the selection, asking the reviewer to pick again or attach a manual image. The draft and manual attachments remain available. A selection extending beyond the visible viewport is cropped to the visible area and the preview warns that it shows only part of the element. PNGs are limited to 2 MiB and the longest edge to 960 pixels. Capture failures leave the text report and manual attachments available.

Automatic capture is refused when a visible iframe found in the page scan overlaps the capture area. This applies to same-origin and cross-origin iframes, and the widget does not inspect their documents. An iframe inside a closed shadow root may be undetectable. Reviewers can pick a different area, attach a manual image with private information hidden, or send the report without an image.

### Content Security Policy

Add the Pinforth web origin to your existing `script-src` (or `script-src-elem` if it governs script tags) and the Pinforth API origin to `connect-src`. For a nonce-based policy with `strict-dynamic`, put the page's script nonce on the widget tag. The lazy capture script uses the same Pinforth web origin, cross-origin SRI, and the existing script nonce when supplied. Native screenshots use a Canvas preview and require no `img-src` exception or new capture permission policy on a normal top-level page. For previews of manually attached files, allow `blob:` in `img-src` if your policy permits. Manual uploads still work when their previews are blocked. If the browser blocks the capture script, including under a Trusted Types policy without an applicable default policy, the widget explains the failure and accepts reports as usual.

Modern browsers use a constructable stylesheet. For older browsers that need the fallback `<style>` tag, allow the widget tag's nonce in the applicable style directive (`style-src-elem` or `style-src`). If styling cannot load, the widget stays hidden and the host page remains usable. The widget requires neither `unsafe-eval` nor `unsafe-inline`.

## Development and releases

```sh
pnpm dev:api
pnpm dev:widget
```

Add the demo URL as a review environment, create a review round and guest link, and open the link in a fresh tab. A fragment-only navigation on a running page does not reload the widget.

`pnpm build:widget` builds the IIFE, checks the 30 KB gzipped core and 12 KB gzipped capture budgets, and writes `apps/web/public/widget/v1.js`, the integrity-checked capture script, the archived pins with their dependencies, and `releases.json`. Build the widget before the web app. The public HTTPS `NEXT_PUBLIC_API_URL` is baked into release bytes.

### Production deploys and rollbacks

Use the private repository to keep the cumulative archive and manifest as durable release inputs. Source them from the latest release record independently of the application revision being deployed. Serialize release preparation and deployment so two deploys cannot use different views of the release history.

1. **Prepare the release.** Start with the latest durable archive, including every previously published core and its capture dependency. Set `NEXT_PUBLIC_API_URL` to the production API URL and, after the first release, set `PINFORTH_WIDGET_RELEASE_BASELINE` to the absolute path of the latest cumulative manifest. In a preparation environment outside production mode, run `pnpm --filter @pinforth/widget build --archive`. The build checks the baseline and adds the exact new core and capture bytes to `packages/widget/releases/` or the directory at `PINFORTH_WIDGET_ARCHIVE_DIR`. For the first release, start without a baseline only after confirming that no previous assets have been published.
2. **Save the release inputs before deployment.** Preserve the updated archive and generated `apps/web/public/widget/releases.json` together in the private repository. The generated manifest becomes the cumulative baseline for this deploy and future rollbacks. Each asset filename records its SHA-256 and the manifest records its SHA-384 SRI. Retain earlier bytes when adding releases.
3. **Build for production.** Supply the current cumulative manifest at `PINFORTH_WIDGET_RELEASE_BASELINE` and the matching archive from the durable release record. Run `pnpm --filter @pinforth/widget build --production` before `pnpm build:web`. `NODE_ENV=production` and `VERCEL_ENV=production` also enforce the gate. The build verifies that the exact rolling core and dependency already exist in the archive and that the archive matches the complete manifest before writing publishable output. Use the same API URL and build dependencies as release preparation.
4. **Verify the deployed assets.** Check that `/widget/releases.json` matches the release record. Verify the archived files return the recorded bytes with the expected CORS and immutable cache headers. Keep the API origin and endpoints that old pins use reachable. Serve the original script bytes. HTTP compression is compatible with SRI.
5. **Roll back through the same production build.** Rebuild the rollback revision with the current verification step, the latest archive and the latest manifest. A platform rollback that swaps in old build output can remove newer pins and the capture chunks referenced by cached newer rolling scripts. Use a rebuilt rollback bundle that serves the full cumulative set.
