#!/usr/bin/env node
// Builds docs/guidebook/ultron-guidebook.pdf from index.html with headless Chrome.
//
//   node docs/guidebook/build.mjs [--out <file.pdf>] [--png <dir>] [--work <dir>] [--chrome <chrome.exe>]
//
// What it does:
//   1. starts headless Chrome on a throwaway profile and opens index.html;
//   2. waits for assets/guide.js to lay the book out into A4 sheets (window.guideReady);
//   3. refuses to go on when the layout reports a problem (a block taller than a sheet, text cut off);
//   4. prints with backgrounds, the CSS page size and a PDF outline, and writes the PDF;
//   5. with --png, renders every PDF page to <dir>/page-NNN.png for a visual check (needs Python with PyMuPDF).
//
// No dependency: Chrome is driven over the DevTools protocol with Node's own WebSocket (Node 22 or newer).
// --work is where the Chrome profile goes (default: the system temp folder); use a path without spaces if a
// tool on your machine trips on them. Nothing here calls a model or the network.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

function flag(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function findChrome() {
  const given = flag("chrome") ?? process.env.CHROME;
  const candidates = [
    given,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  const hit = candidates.find((c) => existsSync(c));
  if (!hit) throw new Error(`Chrome was not found. Pass --chrome <path> (tried: ${candidates.join(", ")}).`);
  return hit;
}

/** Starts Chrome and resolves with its DevTools WebSocket URL. */
function launch(chrome, profile) {
  const child = spawn(
    chrome,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-gpu",
      "--hide-scrollbars",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const url = new Promise((ok, fail) => {
    let seen = "";
    const timer = setTimeout(() => fail(new Error(`Chrome did not print its DevTools URL:\n${seen}`)), 30_000);
    child.stderr.on("data", (chunk) => {
      seen += String(chunk);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen);
      if (m) {
        clearTimeout(timer);
        ok(m[1]);
      }
    });
    child.on("exit", (code) => fail(new Error(`Chrome exited early (${code}):\n${seen}`)));
  });
  return { child, url };
}

/** A minimal DevTools protocol client: send(method, params, sessionId) and once(event). */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => {
    ws.addEventListener("open", ok, { once: true });
    ws.addEventListener("error", () => fail(new Error("cannot connect to Chrome")), { once: true });
  });
  let next = 1;
  const pending = new Map();
  const waiters = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (!p) return;
      if (msg.error) p.fail(new Error(`${p.method}: ${msg.error.message}`));
      else p.ok(msg.result);
      return;
    }
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].event === msg.method) waiters.splice(i, 1)[0].ok(msg.params);
    }
  });
  return {
    send(method, params = {}, sessionId) {
      const id = next++;
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((ok, fail) => pending.set(id, { ok, fail, method }));
    },
    once(event) {
      return new Promise((ok) => waiters.push({ event, ok }));
    },
    close() {
      ws.close();
    },
  };
}

const PNG_SCRIPT = `
import sys, fitz
doc = fitz.open(sys.argv[1])
for i, page in enumerate(doc):
    page.get_pixmap(dpi=int(sys.argv[3])).save(f"{sys.argv[2]}/page-{i + 1:03d}.png")
print(doc.page_count)
`;

function renderPngs(pdf, dir, dpi) {
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (/^page-\d+\.png$/.test(f)) rmSync(join(dir, f));
  const r = spawnSync("python", ["-c", PNG_SCRIPT, pdf, dir, String(dpi)], { encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`build: --png needs Python with PyMuPDF (pip install pymupdf):\n${r.stderr || r.error}`);
    return false;
  }
  console.log(`build: ${r.stdout.trim()} page images in ${dir}`);
  return true;
}

async function main() {
  const out = resolve(flag("out") ?? join(HERE, "ultron-guidebook.pdf"));
  const work = flag("work") ? resolve(flag("work")) : tmpdir();
  mkdirSync(work, { recursive: true });
  const profile = mkdtempSync(join(work, "guidebook-chrome-"));
  const page = pathToFileURL(join(HERE, "index.html")).href;
  const { child, url } = launch(findChrome(), profile);
  let code = 0;
  try {
    const cdp = await connect(await url);
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    const loaded = cdp.once("Page.loadEventFired");
    await cdp.send("Page.navigate", { url: page }, sessionId);
    await loaded;
    const ready = await cdp.send(
      "Runtime.evaluate",
      { expression: "window.guideReady", awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (ready.exceptionDetails) throw new Error(`the page script failed: ${ready.exceptionDetails.text}`);
    const report = ready.result.value ?? {};
    for (const p of report.problems ?? []) console.error(`build: layout problem: ${p}`);
    if ((report.problems ?? []).length > 0) code = 1;
    const pdf = await cdp.send(
      "Page.printToPDF",
      {
        printBackground: true,
        preferCSSPageSize: true,
        marginTop: 0,
        marginBottom: 0,
        marginLeft: 0,
        marginRight: 0,
        generateDocumentOutline: true,
        generateTaggedPDF: true,
      },
      sessionId,
    );
    writeFileSync(out, Buffer.from(pdf.data, "base64"));
    console.log(`build: ${report.sheets ?? "?"} sheets laid out, wrote ${out}`);
    if (flag("report")) writeFileSync(resolve(flag("report")), `${JSON.stringify(report, null, 2)}\n`);
    await cdp.send("Browser.close").catch(() => {});
    cdp.close();
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 300));
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // The profile is a throwaway folder; a locked file there is not worth failing the build for.
    }
  }
  const png = flag("png");
  if (png && !renderPngs(out, resolve(png), Number(flag("dpi") ?? 80))) code = 1;
  process.exitCode = code;
}

main().catch((e) => {
  console.error(`build: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
