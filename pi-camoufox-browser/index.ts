/**
 * fox — stealth Firefox (Camoufox) for pi, over Playwright.
 *
 * Same idea as the browser tool, different engine: Camoufox is a Firefox fork
 * patched in C++, so fingerprint surfaces are spoofed before page JS runs and
 * Juggler never exposes automation to the page. Playwright replaces CDP, which
 * means there is no `raw` action.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ACTIONS, runAction, type FoxInput } from "./src/actions.ts";
import { closeSession } from "./src/session.ts";

const Params = Type.Object(
  {
    action: StringEnum(ACTIONS),
    url: Type.Optional(Type.String({ description: "URL for open/navigate/start" })),
    ref_id: Type.Optional(Type.String({ description: "Tab id from tabs or open" })),
    selector: Type.Optional(
      Type.String({
        description:
          'Playwright selector: CSS, text=Sign in, role=button[name="Send"], xpath=//a[1], or @e3 from snapshot',
      }),
    ),
    text: Type.Optional(Type.String({ description: "Text for type/fill, or for wait" })),
    frame: Type.Optional(
      Type.Union([Type.String(), Type.Number()], {
        description:
          'Scope click/type/text/html/snapshot to a frame: index or url substring from action "frames"',
      }),
    ),
    x: Type.Optional(Type.Number({ description: "Viewport x for a coordinate click (with y)" })),
    y: Type.Optional(Type.Number({ description: "Viewport y for a coordinate click (with x)" })),
    expression: Type.Optional(Type.String({ description: "JS for evaluate" })),
    key: Type.Optional(Type.String({ description: "Key or chord for press: Enter, Control+a" })),
    delta_y: Type.Optional(Type.Number({ description: "Wheel pixels for scroll" })),
    new_tab: Type.Optional(Type.Boolean({ description: "open in a new tab" })),
    submit: Type.Optional(Type.Boolean({ description: "press Enter after type" })),
    force: Type.Optional(Type.Boolean({ description: "skip the click reach check" })),
    js_click: Type.Optional(
      Type.Boolean({ description: "last resort: dispatch a DOM click instead of real input" }),
    ),
    main_world: Type.Optional(
      Type.Boolean({ description: "evaluate in the page's own world (default true)" }),
    ),
    full_page: Type.Optional(Type.Boolean({ description: "screenshot the whole page" })),
    max_chars: Type.Optional(Type.Number({ description: "cap for html/text (default 20000)" })),
    offset: Type.Optional(Type.Number({ description: "start offset for html/text" })),
    filter: Type.Optional(Type.String({ description: "substring filter for network" })),
    limit: Type.Optional(Type.Number({ description: "max rows for network" })),
    timeout_ms: Type.Optional(Type.Number({ description: "per-action timeout" })),
    path: Type.Optional(Type.String({ description: "screenshot output path" })),
    url_includes: Type.Optional(Type.String({ description: "substring for wait on URL" })),
  },
  { additionalProperties: false },
);

export default function foxExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "fox",
    label: "Fox",
    description:
      "Drive a stealth Firefox (Camoufox) browser: navigate, click, type, read HTML/text, run JS, inspect requests, screenshot. Use it for sites that block the normal browser with bot detection.",
    promptSnippet:
      "fox: stealth Firefox browser for sites that block the normal browser (Cloudflare, DataDome, bot walls)",
    promptGuidelines: [
      "Use fox instead of browser when a page is a bot wall: title 'Verifying Connection', 'Just a moment...', or a 403 that the normal browser cannot pass.",
      "Read the fox-browser skill before driving fox through a challenge: it holds the action/field matrix plus the closed-shadow and iframe workflows.",
      "When fox returns a 403 with title 'Verifying Connection', call fox again with action \"text\" after a few seconds before deciding the site blocked you.",
    ],
    parameters: Params,
    async execute(_toolCallId, params, signal, onUpdate) {
      const input = params as FoxInput;
      if (signal?.aborted) {
        return { content: [{ type: "text" as const, text: '{"cancelled":true}' }], details: {} };
      }
      if (input.action === "start" || input.action === "open" || input.action === "navigate") {
        onUpdate?.({
          content: [{ type: "text" as const, text: "fox: browser starting" }],
          details: { action: input.action, status: "launching" },
        });
      }
      let result: Record<string, unknown>;
      let isError = false;
      try {
        result = await runAction(input, signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = { error: message.split("\n")[0], action: input.action };
        isError = true;
      }
      const { image, ...details } = result as Record<string, unknown> & {
        image?: { data: string; mimeType: string };
      };
      const content: (
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      )[] = [{ type: "text", text: JSON.stringify(details) }];
      if (image?.data) {
        content.push({ type: "image", data: image.data, mimeType: image.mimeType });
      }
      return { content, details, isError };
    },
  });

  pi.on("session_shutdown", async (event) => {
    // A reload re-evaluates this module but keeps the browser; only a real
    // exit should take the Firefox process down with it.
    if (event.reason === "quit") await closeSession();
  });
}
