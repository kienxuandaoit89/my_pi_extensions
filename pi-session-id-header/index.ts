// Send the pi session id with every outgoing provider request so gateways,
// proxies, and logs can group or attribute traffic per session.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_HEADERS = ["x-session-id"];

function headerNames(): string[] {
  const configured = (process.env.PI_SESSION_ID_HEADERS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return configured.length > 0 ? configured : DEFAULT_HEADERS;
}

export default function (pi: ExtensionAPI) {
  const headers = headerNames();

  pi.on("before_provider_headers", (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (!sessionId) return;
    for (const name of headers) {
      event.headers[name] = sessionId;
    }
  });
}
