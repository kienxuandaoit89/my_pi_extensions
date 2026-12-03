/**
 * One Camoufox browser per pi process, shared across /reload.
 *
 * The handle lives on globalThis because /reload re-evaluates this module in
 * the same process: a module-level variable would drop the connection and
 * leak the Firefox child process.
 */
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { Camoufox } from "camoucore/camoufox";
import type { Browser, BrowserContext, Page, Request } from "playwright-core";

export interface NetEntry {
  ts: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  ms?: number;
  failed?: string;
}

export interface ConsoleEntry {
  ts: number;
  type: string;
  text: string;
}

export interface FoxSession {
  browser: Browser;
  context: BrowserContext;
  pages: Map<string, Page>;
  ids: WeakMap<Page, string>;
  net: WeakMap<Page, NetEntry[]>;
  console: WeakMap<Page, ConsoleEntry[]>;
  startedAt: number;
  config: FoxConfig;
}

export interface FoxConfig {
  headless: boolean;
  humanize: boolean;
  os: string;
  profile: string;
  timeoutMs: number;
}

const SESSION = Symbol.for("pi.camoufox.session");
const LAUNCHING = Symbol.for("pi.camoufox.launching");
const G = globalThis as unknown as Record<symbol, unknown>;

function hostOs(): string {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function flag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return !/^(0|false|no|off)$/i.test(raw);
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function config(): FoxConfig {
  const headless = flag("PI_CAMOUFOX_HEADLESS", true);
  return {
    headless,
    humanize: flag("PI_CAMOUFOX_HUMANIZE", true),
    // Claiming the host's OS keeps canvas pixels real; another OS turns on
    // canvas noise and makes the browser read as a hardened one.
    os: process.env.PI_CAMOUFOX_OS || hostOs(),
    profile:
      process.env.PI_CAMOUFOX_PROFILE ||
      join(homedir(), ".pi", "agent", "camoufox", "storage-state.json"),
    timeoutMs: positiveInt(process.env.PI_CAMOUFOX_TIMEOUT_MS, 30_000),
  };
}

export function session(): FoxSession | undefined {
  const s = G[SESSION] as FoxSession | undefined;
  if (!s) return undefined;
  if (!s.browser.isConnected()) {
    G[SESSION] = undefined;
    return undefined;
  }
  return s;
}

function attach(page: Page, s: FoxSession): Page {
  // track() runs on the context event and again per action; a second attach
  // would replace the buffer the listeners are writing into.
  if (s.net.has(page)) return page;
  const buf: NetEntry[] = [];
  const pending = new Map<Request, NetEntry>();
  s.net.set(page, buf);
  page.on("request", (req) => {
    const entry: NetEntry = {
      ts: Date.now(),
      method: req.method(),
      url: req.url(),
      type: req.resourceType(),
    };
    buf.push(entry);
    pending.set(req, entry);
    if (buf.length > 400) buf.shift();
  });
  page.on("response", (res) => {
    const entry = pending.get(res.request());
    if (!entry) return;
    entry.status = res.status();
    entry.ms = Date.now() - entry.ts;
    pending.delete(res.request());
  });
  page.on("requestfailed", (req) => {
    const entry = pending.get(req);
    if (!entry) return;
    entry.failed = req.failure()?.errorText ?? "failed";
    entry.ms = Date.now() - entry.ts;
    pending.delete(req);
  });

  const logs: ConsoleEntry[] = [];
  s.console.set(page, logs);
  const pushLog = (type: string, text: string) => {
    logs.push({ ts: Date.now(), type, text });
    if (logs.length > 200) logs.shift();
  };
  page.on("console", (msg) => pushLog(msg.type(), msg.text()));
  page.on("pageerror", (error) => pushLog("pageerror", error.message));

  page.setDefaultTimeout(s.config.timeoutMs);
  return page;
}

export function newRef(page: Page, s: FoxSession): string {
  let id = s.ids.get(page);
  if (id) return id;
  do {
    id = randomBytes(3).toString("hex").toUpperCase();
  } while (s.pages.has(id));
  s.ids.set(page, id);
  s.pages.set(id, page);
  return id;
}

export function track(page: Page, s: FoxSession): Page {
  attach(page, s);
  newRef(page, s);
  return page;
}

export async function saveState(s: FoxSession): Promise<void> {
  try {
    mkdirSync(dirname(s.config.profile), { recursive: true });
    await s.context.storageState({ path: s.config.profile });
    chmodSync(s.config.profile, 0o600);
  } catch {
    // Cookies are a convenience; a failed save must not fail the action.
  }
}

export async function ensureSession(): Promise<FoxSession> {
  const live = session();
  if (live) return live;

  const inflight = G[LAUNCHING] as Promise<FoxSession> | undefined;
  if (inflight) return inflight;

  const cfg = config();
  const launch = (async (): Promise<FoxSession> => {
    // No `viewport`: Camoufox spoofs the window, and an emulated viewport
    // inside it puts mouse coordinates somewhere the page does not expect.
    const browser = (await Camoufox({
      headless: cfg.headless,
      humanize: cfg.humanize,
      main_world_eval: true,
      os: cfg.os,
    })) as unknown as Browser;

    try {
      const storageState = existsSync(cfg.profile) ? cfg.profile : undefined;
      const context = await browser.newContext(storageState ? { storageState } : {});

      const s: FoxSession = {
        browser,
        context,
        pages: new Map(),
        ids: new WeakMap(),
        net: new WeakMap(),
        console: new WeakMap(),
        startedAt: Date.now(),
        config: cfg,
      };
      G[SESSION] = s;
      G[LAUNCHING] = undefined;
      for (const page of context.pages()) track(page, s);
      context.on("page", (page) => track(page, s));
      return s;
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  })();

  G[LAUNCHING] = launch;
  try {
    return await launch;
  } catch (error) {
    G[LAUNCHING] = undefined;
    throw error;
  }
}

/** Current page: the named one, else the last open tab, else a new tab. */
export async function pageFor(s: FoxSession, refId?: string): Promise<{ page: Page; ref: string }> {
  if (refId) {
    const page = s.pages.get(refId.toUpperCase());
    if (!page || page.isClosed()) {
      throw new Error(`no tab with ref_id ${refId}; call fox with action "tabs" for live ids`);
    }
    return { page, ref: newRef(page, s) };
  }
  const open = s.context.pages().filter((p) => !p.isClosed());
  const page = open.at(-1) ?? (await s.context.newPage());
  track(page, s);
  return { page, ref: newRef(page, s) };
}

export async function closeSession(): Promise<boolean> {
  const s = session();
  if (!s) return false;
  await saveState(s);
  G[SESSION] = undefined;
  await s.browser.close().catch(() => {});
  return true;
}
