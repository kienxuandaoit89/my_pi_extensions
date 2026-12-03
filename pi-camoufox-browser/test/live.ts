/**
 * Live stealth check: node test/live.ts
 * Opens a Cloudflare-protected page and waits for real content.
 */
import assert from "node:assert/strict";
import { runAction } from "../src/actions.ts";

const url = process.env.FOX_LIVE_URL ?? "https://www.trustpilot.com/review/www.amazon.com";
const needle = process.env.FOX_LIVE_TEXT ?? "TrustScore";
const deadline = Date.now() + 30_000;

try {
  const open = await runAction({ action: "open", url, timeout_ms: 60_000 });
  console.log(`open: status=${String(open.status)} title=${JSON.stringify(open.title)}`);

  let text = "";
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const out = await runAction({ action: "text", max_chars: 4000, timeout_ms: 30_000 });
    text = String(out.text ?? "");
    if (text.includes(needle)) break;
  }

  assert.ok(text.includes(needle), `real content missing: ${needle}`);
  assert.ok(text.length > 500, `page too short: ${text.length} chars`);
  console.log(`ok   live content: ${text.length} chars, contains ${JSON.stringify(needle)}`);
} catch (error) {
  const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
  console.error(`FAIL live: ${message}`);
  process.exitCode = 1;
} finally {
  await runAction({ action: "quit" }).catch(() => {});
}
