/**
 * Node-only harness for the action layer: node test/run.ts
 * No pi, no model. Proves launch, navigation, read, evaluate, screenshot, quit.
 */
import { runAction, type FoxInput } from "../src/actions.ts";

const steps: FoxInput[] = [
  { action: "help" },
  { action: "start" },
  { action: "open", url: "https://example.com" },
  { action: "text" },
  {
    action: "evaluate",
    expression: "JSON.stringify({t:document.title,h:innerHeight,mw:window.__fox === 1})",
  },
  { action: "evaluate", expression: "window.__fox = 1" },
  { action: "screenshot" },
  { action: "open", url: "https://www.trustpilot.com/review/www.amazon.com" },
  { action: "wait", text: "TrustScore", timeout_ms: 25000 },
  { action: "text", max_chars: 300 },
  { action: "network", filter: "trustpilot", limit: 3 },
  { action: "tabs" },
  { action: "status" },
  { action: "quit" },
];

for (const step of steps) {
  const t = Date.now();
  try {
    const out = await runAction(step);
    const text = JSON.stringify(out);
    console.log(
      `\n[${step.action}] ${Date.now() - t}ms -> ${text.length > 700 ? text.slice(0, 700) + "…" : text}`,
    );
  } catch (error) {
    console.log(
      `\n[${step.action}] FAILED -> ${error instanceof Error ? error.message.split("\n")[0] : error}`,
    );
  }
}
