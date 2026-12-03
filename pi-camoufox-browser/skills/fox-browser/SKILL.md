---
name: fox-browser
description: Drive the fox tool, a stealth Firefox (Camoufox) browser, on sites that block the normal browser — Cloudflare "Just a moment" or "Verifying Connection" pages, DataDome, bot walls, and widgets no selector can reach. Use when a page answers 403 to the normal browser, when a click must land on a closed shadow root or inside a frame, or when the fox action list or field names are unclear.
license: MIT
---

# fox browser

`fox({action, ...})` — one JSON action per call, one browser shared by all tabs. Run `fox({"action":"help"})` for the built-in short list; this skill is the full matrix and the workflows that need more than one call.

## Actions and the fields each one takes

| Action | Fields | Returns |
|---|---|---|
| `help` | — | the short action list |
| `start` | `url?` | `launched`, browser config; no-op if already running |
| `status` | — | `running`, `headless`, `os`, `humanize`, `uptime_ms`, `tabs` |
| `tabs` | — | `ref_id`, url, title per tab |
| `open` / `navigate` | `url`, `new_tab?`, `timeout_ms?` | `ref_id`, `url`, `title`, `status` |
| `show` | `ref_id` | brings the tab to the front |
| `close` | `ref_id` | closes that tab only |
| `frames` | `ref_id?` | every frame: `index`, `url`, `name`, `main` |
| `click` | `selector` **or** `x`+`y`; `frame?`, `ref_id?`, `force?`, `js_click?` | `via` = `humanized` \| `frame-element` \| `mouse` \| `force` \| `js`, plus `hit` for `x`+`y` |
| `type` / `fill` | `selector`, `text`, `frame?`, `submit?` | `filled`, `submit` |
| `press` | `key`, `selector?` | `pressed` |
| `scroll` | `selector?`, `delta_y?` | `scroll` = `{y, h}` |
| `wait` | `selector?` **or** `url_includes?` **or** `text?`, `timeout_ms?` | `waited` |
| `html` / `text` | `selector?`, `frame?`, `max_chars?`, `offset?` | paged `text`, `offset`, `total`, `truncated` |
| `snapshot` | `selector?`, `frame?`, `max_chars?`, `offset?` | accessibility tree with `@eN` refs |
| `evaluate` | `expression`, `frame?`, `main_world?` | `value` (string) |
| `network` | `filter?`, `limit?` | requests seen in the tab, with status and ms |
| `console` | `filter?`, `limit?` | console messages and page errors |
| `screenshot` | `selector?`, `full_page?`, `path?` | `path`, `bytes`, image inline |
| `quit` | — | closes the browser and its process |

`selector` is a Playwright selector — CSS, `text=Sign in`, `role=button[name="Send"]`, `xpath=//a[1]` — or an `@eN` ref from `snapshot`. `ref_id` picks the tab; omit it to use the current one.

## Workflows

**A bot wall answers first.** Cloudflare returns `status: 403` with title `Just a moment...` or `Verifying Connection`. Do not conclude it blocked you. Call `wait` with `text` from the real page, or `text` again a few seconds later; the managed challenge usually passes on its own and the real page arrives in about six seconds.

**Unknown page, unknown controls.** `open` → `snapshot` → `click` with an `@eN` ref. Refs die on navigation, so snapshot again after any `open` or `click` that navigates.

**A widget no selector reaches.** A Cloudflare Turnstile checkbox lives in a closed shadow root inside a frame: `snapshot` does not list it, `frames` shows the frame but its context cannot be evaluated. Measure the box from the page, then click real coordinates:

```js
// evaluate: the widget box, from the hidden response input and its ancestors
(() => {
  const input = document.querySelector('input[name="cf-turnstile-response"]');
  if (!input) return "none"; // widget not rendered yet
  let el = input;
  while (el && el.getBoundingClientRect().height < 40) el = el.parentElement;
  if (!el) return "none";
  const r = el.getBoundingClientRect();
  return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
})()
```

Then `click` with `x: rect.x + 30, y: rect.y + rect.h / 2`. The checkbox sits at the left edge of that box, vertically centred. Headless Firefox gets no reaction from the widget at all; with `PI_CAMOUFOX_HEADLESS=0` the hover is visible. Turnstile also refuses a click that its fingerprint check rejects — that is a Cloudflare decision, not a tool failure, and no amount of retrying changes it.

**Something inside an iframe.** `frames` to get the index or url substring, then pass `frame` to `click`, `type`, `text`, `html`, `snapshot` or `evaluate`. Frame clicks go through `ElementHandle.click`: the humanized `Locator.click` adds the frame origin twice and lands tens of pixels below the target, so never trust a plain `selector` click inside a frame. Frame matching by url/name/id polls for up to five seconds, because a fresh iframe is `about:blank` for a moment.

**A PDF reads short.** Firefox renders PDFs with PDF.js, and `text` reads only the text layer mounted in the DOM — usually the pages in view. `total` and `truncated` describe that DOM, not the file, so `total: 3232, truncated: false` can still be the first two pages of a six-page, 10,063-character document. Read the document through the viewer's own API instead:

```js
// evaluate: every page of the PDF open in the tab
(async () => {
  const app = window.PDFViewerApplication;
  if (!app) return JSON.stringify({ error: "not a PDF tab" });
  await app.initializedPromise;
  let all = "";
  const pages = [];
  for (let p = 1; p <= app.pagesCount; p++) {
    const page = await app.pdfDocument.getPage(p);
    const tc = await page.getTextContent();
    const s = tc.items.map((i) => i.str).join(" ").replace(/\s+/g, " ").trim();
    pages.push({ p, chars: s.length });
    all += s + "\n";
  }
  return JSON.stringify({ pages, total: all.length, text: all });
})()
```

`window.PDFViewerApplication` is a PDF.js global, so this only works in Firefox's viewer; Chromium has no equivalent. A scanned PDF has no text layer and `getTextContent()` returns nothing — rasterize with `pdftoppm` and OCR instead. `evaluate` returns a string, so return matches or a slice, not a 200-page book.

**Reading page state.** `evaluate` runs in the page's own world (`main_world: true`), so it sees the page's globals. Return a JSON string from it and parse on your side; the result is always a string. Use `main_world: false` for the isolated world: same DOM, no page variables.

**Debugging a click.** `click` with `x`+`y` returns `hit`, the element under that point (`tag#id`). If `hit` is not the element you meant, the coordinates or the scroll position are wrong — re-measure with `getBoundingClientRect` and remember it is viewport-relative, so `page.mouse` coordinates match it directly.

## Pitfalls

- **Duplicated controls.** Sticky headers render the same button several times; the tool clicks the first copy on screen, not the first in the DOM.
- **Covered element.** The error names the overlay. `force: true` clicks through it; `js_click: true` dispatches a DOM click and skips the reach check.
- **`text` on a PDF is not the file.** It reads the mounted PDF.js text layer; `truncated: false` only means the DOM ended. Read `PDFViewerApplication.pdfDocument` instead, as shown above.
- **`wait` needs one target.** `selector`, `url_includes` or `text`; a bare `wait` is an error.
- **Timeouts.** Every action takes `timeout_ms`, default 30 s (`PI_CAMOUFOX_TIMEOUT_MS`).
- **No CDP.** Firefox speaks Juggler: there is no `raw` action, no network interception, no `page.emulate`.
- **Cookies persist.** State is saved after each click, type and press to `PI_CAMOUFOX_PROFILE` (`~/.pi/agent/camoufox/storage-state.json`), so a later session arrives logged in. The browser also survives `/reload`.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `PI_CAMOUFOX_HEADLESS` | `1` | `0` shows a real window; needed when a widget must see a human click |
| `PI_CAMOUFOX_HUMANIZE` | `1` | human-like mouse and typing |
| `PI_CAMOUFOX_OS` | host | claimed OS; keep it equal to the host or canvas noise turns on |
| `PI_CAMOUFOX_PROFILE` | `~/.pi/agent/camoufox/storage-state.json` | saved cookies |
| `PI_CAMOUFOX_TIMEOUT_MS` | `30000` | default per-action timeout |
