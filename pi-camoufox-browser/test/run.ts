/**
 * End-to-end harness for the action layer: node test/run.ts
 * Local HTTP server only: no model, no external sites.
 */
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { runAction, type FoxInput } from "../src/actions.ts";

function page(title: string): string {
  return `<!doctype html>
<html>
  <head><title>${title}</title></head>
  <body>
    <h1 id="title">${title}</h1>
    <button id="go" onclick="document.getElementById('out').textContent='clicked'">Go</button>
    <input id="name" />
    <div id="out"></div>
    <iframe id="nested" name="nested" src="/frame"></iframe>
    <script>window.__fox = 7; console.log("fox-test");</script>
  </body>
</html>`;
}

function framePage(): string {
  return `<!doctype html>
<html>
  <head><title>Fox Frame</title></head>
  <body>
    <button id="inner" onclick="parent.document.getElementById('out').textContent='inner'">Inner</button>
  </body>
</html>`;
}

const server = createServer((req, res) => {
  const title = req.url === "/two" ? "Fox Two" : "Fox Test";
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(req.url === "/frame" ? framePage() : page(title));
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address !== "string", "server did not bind");
const base = `http://127.0.0.1:${address.port}`;

let failed = false;

async function step(
  name: string,
  input: FoxInput,
  check: (out: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  const started = Date.now();
  try {
    const out = await runAction(input);
    check(out);
    console.log(`ok   ${name} (${Date.now() - started}ms)`);
    return out;
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`FAIL ${name}: ${message}`);
    throw error;
  }
}

try {
  await step("help", { action: "help" }, (out) => {
    assert.equal(typeof out.help, "string");
    assert.match(out.help as string, /evaluate/);
  });

  await step("status before launch", { action: "status" }, (out) => {
    assert.equal(out.running, false);
  });

  await step("start", { action: "start" }, (out) => {
    assert.equal(out.launched, true);
  });

  await step("open", { action: "open", url: `${base}/` }, (out) => {
    assert.equal(out.status, 200);
    assert.equal(out.title, "Fox Test");
  });

  await step("text", { action: "text" }, (out) => {
    assert.match(out.text as string, /Fox Test/);
  });

  await step("html outer", { action: "html", selector: "#title" }, (out) => {
    assert.equal(out.text, '<h1 id="title">Fox Test</h1>');
  });

  await step("evaluate main world", { action: "evaluate", expression: "window.__fox" }, (out) => {
    assert.equal(out.value, "7");
  });

  const snap = await step("snapshot", { action: "snapshot" }, (out) => {
    assert.match(out.snapshot as string, /button "Go" @e\d+/);
  });
  const goRef = (snap.snapshot as string).match(/button "Go" (@e\d+)/)![1]!;

  await step("click by ref", { action: "click", selector: goRef }, (out) => {
    assert.equal(out.via, "humanized");
  });

  await step("text after click", { action: "text", selector: "#out" }, (out) => {
    assert.equal(out.text, "clicked");
  });

  await step("console", { action: "console", filter: "fox-test" }, (out) => {
    assert.ok((out.total as number) >= 1);
    assert.equal((out.messages as { text: string }[])[0]?.text, "fox-test");
  });

  await step("fill", { action: "fill", selector: "#name", text: "hello fox" }, (out) => {
    assert.equal(out.filled, "#name");
  });

  await step(
    "input value",
    { action: "evaluate", expression: "document.querySelector('#name').value" },
    (out) => {
      assert.equal(out.value, "hello fox");
    },
  );

  await step("network", { action: "network", filter: "127.0.0.1", limit: 5 }, (out) => {
    assert.ok((out.total as number) >= 1);
  });

  await step("frames", { action: "frames" }, (out) => {
    const frames = out.frames as { url: string; main: boolean }[];
    assert.equal(frames.length, 2);
    assert.equal(frames[0]?.main, true);
    assert.match(frames[1]?.url ?? "", /\/frame$/);
  });

  await step(
    "click inside frame",
    { action: "click", frame: "/frame", selector: "#inner" },
    (out) => {
      assert.equal(out.via, "frame-element");
    },
  );

  await step("text after frame click", { action: "text", selector: "#out" }, (out) => {
    assert.equal(out.text, "inner");
  });

  const box = await step(
    "rect of button",
    {
      action: "evaluate",
      expression: "JSON.stringify(document.querySelector('#go').getBoundingClientRect())",
    },
    (out) => {
      assert.match(out.value as string, /"width"/);
    },
  );
  const rect = JSON.parse(box.value as string) as {
    x: number;
    y: number;
    width: number;
    height: number;
  };

  await step(
    "click at coordinates",
    { action: "click", x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
    (out) => {
      assert.equal(out.via, "mouse");
      assert.equal(out.hit, "button#go");
    },
  );

  await step("text after coordinate click", { action: "text", selector: "#out" }, (out) => {
    assert.equal(out.text, "clicked");
  });

  await step(
    "frame scoped text",
    { action: "text", frame: "nested", selector: "#inner" },
    (out) => {
      assert.equal(out.text, "Inner");
    },
  );

  const bad = await runAction({ action: "click", frame: "nope", selector: "#go" }).catch(
    (error: Error) => error.message,
  );
  assert.match(String(bad), /no frame matched "nope"; frames: /);
  console.log("ok   unknown frame reports the frame list");

  const shot = await step("screenshot", { action: "screenshot", full_page: true }, (out) => {
    assert.equal(typeof out.path, "string");
    assert.ok((out.bytes as number) > 0);
    const image = out.image as { data: string; mimeType: string };
    assert.equal(image.mimeType, "image/png");
    assert.ok(image.data.length > 0);
  });
  assert.ok(existsSync(shot.path as string) && statSync(shot.path as string).size > 0);

  const second = await step(
    "open new tab",
    { action: "open", url: `${base}/two`, new_tab: true },
    (out) => {
      assert.equal(out.title, "Fox Two");
    },
  );
  assert.equal(typeof second.ref_id, "string");

  await step("tabs", { action: "tabs" }, (out) => {
    assert.equal((out.tabs as unknown[]).length, 2);
  });

  await step("close tab", { action: "close", ref_id: second.ref_id as string }, (out) => {
    assert.equal(out.closed, second.ref_id);
  });

  await step("tabs after close", { action: "tabs" }, (out) => {
    assert.equal((out.tabs as unknown[]).length, 1);
  });
} catch {
  // step() already reported the failure
} finally {
  await runAction({ action: "quit" }).catch(() => {});
  server.closeAllConnections();
  server.close();
}

process.exitCode = failed ? 1 : 0;
