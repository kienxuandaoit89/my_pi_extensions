/**
 * The fox action dispatcher. No pi imports: this layer is testable with node.
 */
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Frame, Locator, Page } from "playwright-core";
import {
  closeSession,
  config,
  ensureSession,
  newRef,
  pageFor,
  saveState,
  session,
  track,
  type FoxSession,
} from "./session.ts";

export interface FoxInput {
  action: string;
  url?: string;
  ref_id?: string;
  selector?: string;
  frame?: string | number;
  x?: number;
  y?: number;
  text?: string;
  expression?: string;
  key?: string;
  delta_y?: number;
  new_tab?: boolean;
  submit?: boolean;
  force?: boolean;
  js_click?: boolean;
  main_world?: boolean;
  full_page?: boolean;
  max_chars?: number;
  offset?: number;
  filter?: string;
  limit?: number;
  timeout_ms?: number;
  path?: string;
  url_includes?: string;
}

export type FoxResult = Record<string, unknown>;

const SCREENSHOT_DIR = join(tmpdir(), "pi-camoufox");
const DEFAULT_MAX_CHARS = 20_000;

export const ACTIONS = [
  "help",
  "start",
  "status",
  "tabs",
  "open",
  "navigate",
  "show",
  "close",
  "frames",
  "click",
  "type",
  "fill",
  "press",
  "scroll",
  "wait",
  "html",
  "text",
  "snapshot",
  "evaluate",
  "network",
  "console",
  "screenshot",
  "quit",
] as const;

export const HELP = [
  "fox: stealth Firefox (Camoufox) over Playwright. One JSON action per call.",
  "",
  "Actions:",
  "  help                                  this list",
  "  start [url]                           launch the browser (lazy otherwise)",
  "  status                                session, config, tabs",
  "  tabs                                  list tabs with ref_id",
  "  open {url, new_tab?}                  go to url, in the current tab or a new one",
  "  navigate {url}                        alias of open without new_tab",
  "  show {ref_id}                         bring a tab to the front",
  "  close {ref_id}                        close a tab",
  "  frames                                list frames: index, url, name",
  "  click {selector | x,y, frame?, force?, js_click?}  humanized click",
  "                                        x,y click viewport coords with a real mouse",
  "                                        frame scopes selector to a frame (see frames)",
  "  type {selector, text, submit?}        humanized fill, Enter when submit",
  "  fill                                  alias of type",
  "  press {key, selector?}                key or chord: Enter, Control+a",
  "  scroll {selector?, delta_y?}          into view, then a wheel of delta_y",
  "  wait {selector? | url_includes? | text?, timeout_ms?}",
  "  html {selector?, max_chars?, offset?} outerHTML, or one element's",
  "  text {selector?, max_chars?, offset?} innerText, or one element's",
  "  snapshot {selector?, max_chars?, offset?} accessibility tree with @e refs",
  "  evaluate {expression, main_world?}    JS in the page; returns the value",
  "  network {filter?, limit?}             requests seen in this tab",
  "  console {filter?, limit?}             console and page errors from this tab",
  "  screenshot {selector?, full_page?, path?} PNG path plus the image inline",
  "  quit                                  close the browser",
  "",
  "selector is a Playwright selector: CSS (.item, #id), text=Sign in,",
  'role=button[name="Send"], or xpath=//a[1]. ref_id comes from tabs/open.',
  "",
  "Pitfalls: a Cloudflare interstitial answers 403 and title 'Verifying",
  "Connection' first; snapshot again after a few seconds instead of bailing.",
  "evaluate runs in the main world by default; main_world:false isolates it.",
  "A Turnstile checkbox lives in a closed shadow root: no selector reaches it.",
  "Read its rect with evaluate, then click x,y with a real mouse.",
].join("\n");

function slice(
  raw: string,
  maxChars?: number,
  offset?: number,
): { text: string; offset: number; total: number; truncated: boolean } {
  const total = raw.length;
  const start = Math.max(0, Math.floor(offset ?? 0));
  const cap = Math.max(1, Math.floor(maxChars ?? DEFAULT_MAX_CHARS));
  const body = raw.slice(start, start + cap);
  return { text: body, offset: start, total, truncated: start + body.length < total };
}

/** A Page or a Frame: both expose locator() and both can be clicked. */
type Scope = Page | Frame;

function isFrame(scope: Scope): scope is Frame {
  return typeof (scope as Frame).frameElement === "function";
}

/**
 * Click inside an iframe through the ElementHandle API.
 *
 * The humanized Locator.click adds the frame origin itself and then lets the
 * mouse move add it again, so the press lands tens of pixels below the target.
 * ElementHandle.click is Playwright's own and measures in page coordinates.
 */
async function clickInFrame(frame: Frame, selector: string, timeout: number): Promise<string> {
  const handle = await locatorFor(frame, selector).first().elementHandle({ timeout });
  if (!handle) throw new Error(`selector matched no element: ${selector}`);
  try {
    await handle.click({ timeout });
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new Error(`${message} | frame click failed for ${selector}`, { cause: error });
  } finally {
    await handle.dispose().catch(() => {});
  }
  return "frame-element";
}

function ownerPage(scope: Scope): Page {
  return typeof (scope as Frame).page === "function" ? (scope as Frame).page() : (scope as Page);
}

/** Bring the iframe itself on screen: scrolling inside a frame never moves the page. */
async function revealScope(scope: Scope): Promise<void> {
  if (typeof (scope as Frame).frameElement !== "function") return;
  try {
    const handle = await (scope as Frame).frameElement();
    await handle?.scrollIntoViewIfNeeded();
  } catch {
    // Detached or cross-process frame: the click path reports it.
  }
}

/**
 * Click the first copy that is on screen: sticky headers render duplicates.
 *
 * Real input only. A covered element is reported, not silently clicked through
 * an overlay: `force` dispatches anyway, `js_click` dispatches a DOM click.
 */
async function clickVisible(
  scope: Scope,
  selector: string,
  force: boolean,
  timeout: number,
  jsClick = false,
): Promise<string> {
  await revealScope(scope);
  if (isFrame(scope)) return clickInFrame(scope, selector, timeout);
  const candidates = await waitAttached(scope, selector, timeout);
  if (candidates.length === 0) throw new Error(`selector matched no element: ${selector}`);
  const { w, h } = await viewport(ownerPage(scope));

  const ranked: { loc: Locator; inView: number }[] = [];
  for (const loc of candidates) {
    const rect = await loc.boundingBox().catch(() => null);
    const inside =
      rect &&
      rect.y >= -4 &&
      rect.y + rect.height <= h + 8 &&
      rect.x >= -4 &&
      rect.x + rect.width <= w + 8;
    ranked.push({ loc, inView: inside ? 0 : 1 });
  }
  ranked.sort((a, b) => a.inView - b.inView);

  const deadline = Date.now() + timeout;
  let lastError: unknown;
  for (const { loc } of ranked.slice(0, 6)) {
    const remaining = deadline - Date.now();
    if (remaining < 500) break;
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: Math.min(3000, remaining) }).catch(() => {});
      // A short per-copy budget: a hidden duplicate must not eat the whole call.
      await loc.click({ timeout: Math.min(remaining, 6000) });
      return "humanized";
    } catch (error) {
      lastError = error;
    }
  }

  const target = ranked[0]?.loc;
  if (target && force) {
    await target.click({ timeout: Math.min(5000, timeout), force: true });
    return "force";
  }
  if (target && jsClick) {
    await target.evaluate((el) => (el as HTMLElement).click());
    return "js";
  }

  const message = lastError instanceof Error ? lastError.message.split("\n")[0] : String(lastError);
  throw new Error(
    `${message} | if the element is covered by an overlay: force:true clicks it anyway, js_click:true dispatches a DOM click`,
  );
}

async function viewport(page: Page): Promise<{ w: number; h: number }> {
  const raw = await page.evaluate("mw:JSON.stringify({w:innerWidth,h:innerHeight})");
  return JSON.parse(raw as string) as { w: number; h: number };
}

/** Accept a Playwright selector or an @e ref from snapshot. */
function locatorFor(scope: Scope, selector: string): Locator {
  if (selector.startsWith("@")) return scope.locator(`aria-ref=${selector.slice(1)}`);
  return scope.locator(selector);
}

/** Resolve a selector only after its first match attaches; all() never waits. */
async function waitAttached(scope: Scope, selector: string, timeout: number): Promise<Locator[]> {
  const loc = locatorFor(scope, selector);
  try {
    await loc.first().waitFor({ state: "attached", timeout });
  } catch {
    throw new Error(`selector matched no element: ${selector}`);
  }
  return loc.all();
}

async function visibleTarget(scope: Scope, selector: string, timeout: number): Promise<Locator> {
  await revealScope(scope);
  const candidates = await waitAttached(scope, selector, timeout);
  if (candidates.length === 0) throw new Error(`selector matched no element: ${selector}`);
  const { w, h } = await viewport(ownerPage(scope));
  for (const candidate of candidates) {
    const rect = await candidate.boundingBox().catch(() => null);
    if (
      rect &&
      rect.y >= -4 &&
      rect.y + rect.height <= h + 8 &&
      rect.x >= -4 &&
      rect.x + rect.width <= w + 8
    ) {
      return candidate;
    }
  }
  return candidates[0]!;
}

async function describe(page: Page, s: FoxSession): Promise<FoxResult> {
  return {
    ref_id: newRef(page, s),
    url: page.url(),
    title: await page.title().catch(() => ""),
  };
}

/**
 * Pick a frame by index, url substring or name.
 *
 * Needed because a closed shadow root hides its iframe from every selector:
 * page.frames() still sees it, page.locator() cannot reach it.
 */
async function resolveFrame(page: Page, spec: string | number, timeout: number): Promise<Frame> {
  const text = String(spec).trim();
  const deadline = Date.now() + Math.min(timeout, 5000);
  // A fresh iframe is about:blank for a moment: poll instead of failing once.
  for (;;) {
    const frames = page.frames();
    if (/^-?\d+$/.test(text)) {
      const raw = Number(text);
      const frame = frames[raw < 0 ? frames.length + raw : raw];
      if (frame) return frame;
    } else {
      const needle = text.toLowerCase();
      for (const frame of frames) {
        if (frame === page.mainFrame()) continue;
        if (frame.url().toLowerCase().includes(needle) || frame.name().toLowerCase() === needle) {
          return frame;
        }
        // An id match on about:blank is the iframe before its first document.
        if (!frame.url() || frame.url() === "about:blank") continue;
        const handle = await frame.frameElement().catch(() => null);
        const attrs = await handle
          ?.evaluate((el) => `${el.id} ${el.getAttribute("name") ?? ""}`.toLowerCase())
          .catch(() => "");
        if (attrs?.split(" ").includes(needle)) return frame;
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const list = page
    .frames()
    .map((f, i) => `${i}: ${f.url().slice(0, 90) || "(empty)"}`)
    .join("; ");
  throw new Error(`no frame matched ${JSON.stringify(spec)}; frames: ${list}`);
}

/** A real mouse click at viewport coordinates: the only way into a closed shadow root. */
async function clickAt(
  page: Page,
  x: number,
  y: number,
): Promise<{ via: string; hit: string | null }> {
  const { w, h } = await viewport(page);
  const cx = Math.min(Math.max(0, Math.round(x)), Math.max(0, w - 1));
  const cy = Math.min(Math.max(0, Math.round(y)), Math.max(0, h - 1));
  const hit = await page
    .evaluate(
      ([px, py]: [number, number]) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return null;
        return el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "");
      },
      [cx, cy] as [number, number],
    )
    .catch(() => null);
  await page.mouse.move(cx, cy, { steps: 12 });
  await page.mouse.down();
  await page.mouse.up();
  return { via: "mouse", hit: typeof hit === "string" ? hit : null };
}

export async function runAction(input: FoxInput, signal?: AbortSignal): Promise<FoxResult> {
  const action = (input.action || "help").toLowerCase();
  const timeout = Math.max(1000, Math.floor(input.timeout_ms ?? config().timeoutMs));

  if (action === "help") return { help: HELP };
  if (action === "status") {
    const s = session();
    if (!s) return { running: false, profile: config().profile };
    const tabs = [];
    for (const [ref, page] of s.pages) {
      if (page.isClosed()) continue;
      tabs.push({ ref_id: ref, url: page.url(), title: await page.title().catch(() => "") });
    }
    return {
      running: true,
      headless: s.config.headless,
      os: s.config.os,
      humanize: s.config.humanize,
      profile: s.config.profile,
      uptime_ms: Date.now() - s.startedAt,
      tabs,
    };
  }
  if (action === "quit") return { closed: await closeSession() };

  if (signal?.aborted) throw new Error("cancelled");

  const s = await ensureSession();
  if (action === "start") {
    const out: FoxResult = {
      launched: true,
      headless: s.config.headless,
      os: s.config.os,
      humanize: s.config.humanize,
    };
    if (input.url) return { ...out, ...(await goto(s, input.url, false, timeout)) };
    return out;
  }

  if (action === "tabs") {
    const tabs = [];
    for (const [ref, page] of s.pages) {
      if (page.isClosed()) continue;
      tabs.push({ ref_id: ref, url: page.url(), title: await page.title().catch(() => "") });
    }
    return { tabs };
  }

  if (action === "open" || action === "navigate") {
    if (!input.url) throw new Error(`${action} needs url`);
    return goto(s, input.url, Boolean(input.new_tab), timeout);
  }

  const { page, ref } = await pageFor(s, input.ref_id);

  if (action === "show") {
    await page.bringToFront();
    return { ...(await describe(page, s)), front: true };
  }

  if (action === "close") {
    const url = page.url();
    await page.close();
    s.pages.delete(ref);
    return { closed: ref, url };
  }

  if (action === "frames") {
    const frames = page.frames().map((f, index) => ({
      index,
      url: f.url(),
      name: f.name(),
      main: f === page.mainFrame(),
    }));
    return { ...(await describe(page, s)), total: frames.length, frames };
  }

  if (action === "snapshot") {
    const scope = input.frame === undefined ? page : await resolveFrame(page, input.frame, timeout);
    const target = input.selector ? locatorFor(scope, input.selector) : scope.locator("body");
    const yaml = await target.ariaSnapshot({ mode: "ai", timeout });
    const snapshot = yaml.replace(/\[ref=([^\]]+)\]/g, "@$1");
    const out = slice(snapshot, input.max_chars, input.offset);
    return {
      ...(await describe(page, s)),
      snapshot: out.text,
      offset: out.offset,
      total: out.total,
      truncated: out.truncated,
      selector: input.selector ?? "body",
    };
  }

  if (action === "click") {
    if (input.x !== undefined && input.y !== undefined) {
      const out = await clickAt(page, input.x, input.y);
      await saveState(s);
      return { ...(await describe(page, s)), clicked: { x: input.x, y: input.y }, ...out };
    }
    if (!input.selector) throw new Error("click needs selector, or x and y");
    const scope = input.frame === undefined ? page : await resolveFrame(page, input.frame, timeout);
    const via = await clickVisible(
      scope,
      input.selector,
      Boolean(input.force),
      timeout,
      Boolean(input.js_click),
    );
    await saveState(s);
    return { ...(await describe(page, s)), clicked: input.selector, via };
  }

  if (action === "type" || action === "fill") {
    if (!input.selector) throw new Error(`${action} needs selector`);
    if (input.text === undefined) throw new Error(`${action} needs text`);
    const scope = input.frame === undefined ? page : await resolveFrame(page, input.frame, timeout);
    const target = await visibleTarget(scope, input.selector, timeout);
    await target.fill(input.text, { timeout });
    if (input.submit) await page.keyboard.press("Enter");
    await saveState(s);
    return { ...(await describe(page, s)), filled: input.selector, submit: Boolean(input.submit) };
  }

  if (action === "press") {
    if (!input.key) throw new Error("press needs key");
    if (input.selector) {
      const target = locatorFor(page, input.selector).first();
      await target.waitFor({ state: "attached", timeout });
      await target.press(input.key, { timeout });
    } else await page.keyboard.press(input.key);
    await saveState(s);
    return { ...(await describe(page, s)), pressed: input.key };
  }

  if (action === "scroll") {
    if (input.selector) {
      const target = locatorFor(page, input.selector).first();
      await target.waitFor({ state: "attached", timeout });
      await target.scrollIntoViewIfNeeded({ timeout });
    }
    const dy = input.delta_y ?? (input.selector ? 0 : 600);
    if (dy) await page.mouse.wheel(0, dy);
    const pos = await page.evaluate(
      "mw:JSON.stringify({y:Math.round(scrollY),h:document.documentElement.scrollHeight})",
    );
    return { ...(await describe(page, s)), scroll: JSON.parse(pos as string) };
  }

  if (action === "wait") {
    if (input.selector)
      await locatorFor(page, input.selector).first().waitFor({ timeout, state: "visible" });
    else if (input.url_includes) {
      const needle = input.url_includes;
      await page.waitForURL((url) => url.href.includes(needle), { timeout });
    } else if (input.text) {
      await page.waitForFunction(
        (needle: string) => (document.body?.innerText ?? "").includes(needle),
        input.text,
        { timeout },
      );
    } else throw new Error("wait needs selector, url_includes or text");
    return { ...(await describe(page, s)), waited: true };
  }

  if (action === "html" || action === "text") {
    const scope = input.frame === undefined ? page : await resolveFrame(page, input.frame, timeout);
    const raw = input.selector
      ? await (async () => {
          const loc = await visibleTarget(scope, input.selector, timeout);
          return action === "html"
            ? loc.evaluate((el) => el.outerHTML, undefined, { timeout })
            : loc.innerText({ timeout });
        })()
      : await (async () =>
          action === "html"
            ? page.content()
            : page.evaluate("mw:document.body ? document.body.innerText : ''"))();
    const body = typeof raw === "string" ? raw : String(raw);
    const out = slice(body, input.max_chars, input.offset);
    return { ...(await describe(page, s)), ...out, selector: input.selector ?? "document" };
  }

  if (action === "evaluate") {
    if (!input.expression) throw new Error("evaluate needs expression");
    const scope = input.frame === undefined ? page : await resolveFrame(page, input.frame, timeout);
    const mainWorld = input.main_world !== false;
    const expr = mainWorld ? `mw:${input.expression}` : input.expression;
    let value: unknown;
    try {
      value = await scope.evaluate(expr);
    } catch (error) {
      // A wrapper that only takes one expression rejects statements; retry wrapped.
      if (!mainWorld) throw error;
      value = await scope.evaluate(`mw:eval(${JSON.stringify(input.expression)})`);
    }
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
    return { ...(await describe(page, s)), value: text };
  }

  if (action === "network") {
    const entries = s.net.get(page) ?? [];
    const needle = input.filter?.toLowerCase();
    const matched = needle
      ? entries.filter((e) => e.url.toLowerCase().includes(needle) || e.type.includes(needle))
      : entries;
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 40)));
    return {
      ...(await describe(page, s)),
      total: entries.length,
      shown: Math.min(limit, matched.length),
      requests: matched.slice(-limit),
    };
  }

  if (action === "console") {
    const entries = s.console.get(page) ?? [];
    const needle = input.filter?.toLowerCase();
    const matched = needle
      ? entries.filter((e) => e.text.toLowerCase().includes(needle) || e.type.includes(needle))
      : entries;
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 40)));
    return {
      ...(await describe(page, s)),
      total: entries.length,
      shown: Math.min(limit, matched.length),
      messages: matched.slice(-limit),
    };
  }

  if (action === "screenshot") {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const file = input.path || join(SCREENSHOT_DIR, `fox-${Date.now()}.png`);
    if (input.selector) {
      const target = locatorFor(page, input.selector).first();
      await target.waitFor({ state: "attached", timeout });
      await target.screenshot({ path: file, timeout });
    } else await page.screenshot({ path: file, fullPage: Boolean(input.full_page), timeout });
    return {
      ...(await describe(page, s)),
      path: file,
      bytes: statSync(file).size,
      full_page: Boolean(input.full_page),
      image: { data: readFileSync(file).toString("base64"), mimeType: "image/png" },
    };
  }

  throw new Error(`unknown action ${action}; call fox with action "help"`);
}

async function goto(
  s: FoxSession,
  url: string,
  newTab: boolean,
  timeout: number,
): Promise<FoxResult> {
  const page = newTab ? track(await s.context.newPage(), s) : (await pageFor(s)).page;
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
  await page.bringToFront().catch(() => {});
  return {
    ...(await describe(page, s)),
    status: response?.status() ?? null,
    note: "a challenge page answers 403 first; call wait or text again before concluding",
  };
}
