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
- A report includes the reviewer's title, description, type, priority, and optional attached images. The widget automatically includes the page origin and path, viewport and pixel ratio, scroll position, browser metadata (user agent, language and platform), and capture time. Query strings, fragments and URL userinfo are removed. A selected element adds its structural CSS locator (left out when it is nested too deeply for one), a generic tag label and its page coordinates, all recorded when it was picked. Later changes to the page don't discard them.
- The automatic report fields contain no page text or HTML. During an authorized review, deliberately picking an element and choosing to capture can include visible page text in the screenshot's pixels. The capture script does not read form values, host cookies or storage, or serialize the DOM. The widget does not monitor console messages or record network traffic. The API accepts legacy payloads but strips old DOM labels, attributes and nonstructural locators before storing new reports. Existing historical records remain in the agency's issue history.
- Add `data-pinforth-private` to a region, such as `<section data-pinforth-private>`, to exclude it and its whole marked subtree from element picking and selected-area capture. Marked protection follows composed content through open shadow roots, slotted nodes, `display: contents` wrappers, and positioned or fixed descendants even when an ancestor lies outside the crop. Forms, form fields, editable content and text-security regions can be picked, because a report never carries their text or values, but they are kept out of screenshots. Reviewers can choose **Report without selecting an element**. If a page path contains private identifiers or credentials, put `data-pinforth-private` on `<html>` or `<body>` so whole-page reports use the origin alone.
- Manually added or pasted images upload when added. The selected-area screenshot stays local until Send, and it shares the three-image limit. Check the preview and written feedback before sharing. Privacy markers cannot mask pixels in an image attached by hand.

### Selected-area screenshots

Use **Report an issue** and select a page element. Pinforth offers **Capture selected area**; an explicit click opens the browser's share prompt, and the reviewer must choose the current browser tab. The browser initially grants a tab capture stream; Pinforth asks browser Region Capture to crop that stream to the selected element, extracts only one successfully cropped frame, and stops the stream immediately. No audio, recording, full-tab frame, stream upload or continuous recording is requested or created. The widget hides its own controls for that frame and adds an outline around the captured element. Open the preview in the form, remove it, or choose **Retake** and select again. Forms, form fields and marked regions are never offered a screenshot. The option to turn screenshot offers off is available before picking and in the selected-element form. The preference stays in the current tab when the browser allows it. **Report without selecting an element** leaves capture off for that report. If capture fails, is denied, or is unsupported, send the report as usual or attach an image.

Capture uses `getDisplayMedia` with browser Region Capture (`CropTarget.fromElement` and `track.cropTo`) and requires a secure context and a desktop Chromium browser with tab region capture, such as current Chrome or Edge. Pinforth does not construct or reconstruct a screenshot from DOM content. The page never prompts without the reviewer's click. Pinforth rejects monitors, windows, applications, non-current-tab sources where Region Capture cannot target the current document, audio tracks and additional video tracks, and validates all of this before cropping and before extracting any frame. Wrong-tab capture is rejected by native Region Capture (`cropTo` rejects a current-document target) rather than by Capture Handle inspection. Pinforth never reads, configures or resets the host page's Capture Handle settings. Words and links inside a line of text can't be captured on their own, so they aren't offered one either. Browsers without these APIs, including Firefox, Safari and phones, aren't offered screenshots and never download the capture script; attaching an image works everywhere.

The screenshot contains the actual visible pixels of the selected element, including images, SVG icons, CSS effects and opaque overlays. Pinforth refuses capture if protected content that could intersect the selection is detectable: an element with `data-pinforth-private` and its whole marked subtree, a form control, editable content, a `-webkit-text-security` field or another reportable restriction. Protection follows the composed tree through DOM children, open shadow roots, slots, `display: contents` wrappers, and positioned or fixed descendants of off-crop ancestors; it is not pruned merely because a parent's box misses the crop. Generated `::before`/`::after` content and list markers on a protected element also refuse capture when its computed style says it could paint inside the selection, or when that can't be worked out. The extracted frame can't be larger than the selection or shaped like the whole tab instead, so an uncropped tab is never kept. Pinforth revalidates before prompting, after permission resolves and the widget is hidden, before cropping, before each frame extraction attempt, and after extraction/stream stop before accepting the image. If the selection's layout changes, something changes within it, or private or embedded content is added, removed or altered anywhere while the frame is taken, the frame is discarded and the reviewer is asked to retry or use a manual screenshot. Other changes elsewhere on the page, such as a clock or a carousel, don't matter. If the safety scan cannot finish within its node/time budget, capture is refused rather than assumed safe. It never falls back to an approximate DOM drawing or a masked placeholder. Closed shadow roots cannot be inspected by page script, so Pinforth captures only their visible rendered result and never reads hidden DOM or reconstructs hidden text. A visible sensitive control inside a closed shadow root cannot be detected automatically; review the preview before sending or attach a manual screenshot. Mark sensitive regions outside forms before review.

If the selected element moves while the screenshot is being taken, the widget discards the capture and offers another try. If the element has left the page, or the page address has changed, the widget stops offering a screenshot for that pick. The report keeps the picked element, the draft and manual attachments either way. A selection extending beyond the visible viewport is cropped to the visible area and the preview warns that it shows only part of the element. PNGs are limited to 2 MiB and the longest edge to 960 pixels. Capture failures leave the text report and manual attachments available.

Capture is refused when a visible embedded document (`iframe`, `frame`, `object`, `embed`, `fencedframe` or `portal`) found in the page scan overlaps the capture area. This applies whatever its origin, and the widget does not inspect its document. An embedded document inside a closed shadow root may be undetectable. Reviewers can pick a different area, attach a manual image with private information hidden, or send the report without an image.

### Content Security Policy

Add the Pinforth web origin to your existing `script-src` (or `script-src-elem` if it governs script tags) and the Pinforth API origin to `connect-src`. For a nonce-based policy with `strict-dynamic`, put the page's script nonce on the widget tag. The lazy capture script uses the same Pinforth web origin, cross-origin SRI, and the existing script nonce when supplied. Native screenshots use a Canvas preview and require no `img-src` exception or new capture permission policy on a normal top-level page. For previews of manually attached files, allow `blob:` in `img-src` if your policy permits. Manual uploads still work when their previews are blocked. If the browser blocks the capture script, including under a Trusted Types policy without an applicable default policy, the widget explains the failure and accepts reports as usual.

Modern browsers use a constructable stylesheet. For older browsers that need the fallback `<style>` tag, allow the widget tag's nonce in the applicable style directive (`style-src-elem` or `style-src`). If styling cannot load, the widget stays hidden and the host page remains usable. The widget requires neither `unsafe-eval` nor `unsafe-inline`.

## Development and releases

```sh
pnpm dev:api
pnpm dev:widget
```

Add the demo URL as a review environment, create a review round and guest link, and open the link in a fresh tab. A fragment-only navigation on a running page does not reload the widget.

`pnpm build:widget` builds the IIFE, checks the 30 KB gzipped core and 12 KB gzipped capture budgets, and writes `apps/web/public/widget/v1.js`, the integrity-checked capture script, the archived pins with their dependencies, and `releases.json`. Build the widget before the web app. It never changes the release archive.

### Production deploys and rollbacks

`packages/widget/releases/` is the committed release archive. It holds every published core and capture script, byte for byte, and `releases.json`, the manifest that lists them. Never edit or delete archived scripts. A production build publishes only bytes that are already in the archive, which keeps integrity-pinned installations working.

1. **Prepare the release** whenever the widget's built output changes, in the same pull request:

   ```sh
   NEXT_PUBLIC_API_URL=https://api.example.com pnpm --filter @pinforth/widget release
   ```

   In PowerShell, set the variable first with `$env:NEXT_PUBLIC_API_URL = "https://api.example.com"`, and clear it afterwards with `Remove-Item Env:NEXT_PUBLIC_API_URL` so local builds don't use the production API. Use the exact production API URL, because it is baked into the bytes. The command checks the existing archive against its manifest, then adds the new core, capture script and manifest entry. The first release starts the archive and needs nothing set up beforehand.
2. **Commit** the new files in `packages/widget/releases/`. Prepare one release at a time: when two branches both add one, rebase the second and run the command again.
3. **Deploy.** Supply the latest published manifest from the durable release record outside the application checkout and set `PINFORTH_WIDGET_RELEASE_BASELINE` to its absolute path. For the first deploy, confirm that nothing has been published and seed this record from the first prepared release. Vercel production builds and builds using `--production` require this baseline. Without `VERCEL_ENV`, the check also applies to ordinary builds with a public HTTPS API URL. For a local build against an HTTPS tunnel, add `--no-archive`. Before writing output, the production build checks that the archive matches its own manifest, contains the current rolling widget and retains every release in the published baseline. Preview builds skip the check and never touch the archive.
4. **Verify the deployed assets.** Check that `/widget/releases.json` matches the candidate archive manifest and that archived files return the recorded bytes with the expected CORS and immutable cache headers. Keep the API origin and endpoints that old pins use reachable. HTTP compression is compatible with SRI. Serialize production deploys and advance the durable baseline to the verified manifest before the next deploy or rollback.
5. **Roll back the code, never the archive.** A plain `git revert`, or GitHub's Revert button, also removes the reverted release's files, which breaks sites and open pages that still use them. CI fails if a published file is changed or removed. Revert like this instead (add `-m 1` for a merge commit):

   ```sh
   git revert -n <commit>
   git checkout HEAD -- packages/widget/releases
   git commit -m "revert: <what>"
   ```

   If CI then says the release is out of date, run step 1 again. Restoring old platform build output can remove newer pins and the capture scripts that cached copies of newer widgets still request. When rebuilding older code, use the current build validation, the published baseline from step 3 and `PINFORTH_WIDGET_ARCHIVE_DIR` pointing to the current archive.
