// Scroll the production Items list end to end: it must draw only the cards near
// the viewport, and still show every item, in order, without blank space.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
const fixture = JSON.parse(await readFile(join(dist, "contract.json"), "utf8"));
const COUNT = 400;
const MAX_DRAWN = 60;
// Fixed calendar fixture; the route pins the range rather than using the clock.
const [from, to] = ["2020-01-04", "2020-01-10"];
fixture.generated_at = `${to}T23:59:59Z`;
fixture.timezone = "UTC";
for (const key of ["activities", "edges", "repo_metrics", "repo_stats", "repos", "review_threads"]) fixture[key] = [];
delete fixture.activity_daily;
const sample = fixture.items[0];
const titleOf = i => `item ${String(i).padStart(3, "0")}`;
// Newest first, matching the page's default sort. Titles and labels vary so the
// cards wrap to different heights.
const itemAt = i => {
  const updated = new Date(Date.parse(`${to}T12:00:00Z`) - i * 60_000).toISOString();
  return {
    ...sample, id: `${sample.source_id}|item-${i}`, external_id: `item-${i}`, project_path: "example/widgets",
    iid: i + 1, url: `https://example.com/items/${i}`, title: `${titleOf(i)}${" with a long title".repeat(Math.abs(i) % 7)}`,
    state: i % 3 ? "closed" : "open", created_at: `${from}T12:00:00Z`, updated_at: updated, closed_at: null,
    labels: sample.labels.slice(0, Math.abs(i) % 4),
  };
};
const items = Array.from({ length: COUNT }, (_, i) => itemAt(i));
// What a sync can bring: far more new items than the list draws outside its view.
const newItems = Array.from({ length: 40 }, (_, i) => ({ ...itemAt(-1 - i), title: `new ${i}${" with a long title".repeat(i % 7)}`, iid: 1000 + i }));
fixture.items = items;

let rangeLoads = 0;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/contract.json" || path === "/api/range") {
    rangeLoads += 1;
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(fixture));
    return;
  }
  if (path.startsWith("/api/")) { res.writeHead(404).end(); return; }
  try {
    const file = join(dist, path === "/" ? "index.html" : path);
    if (!file.startsWith(dist + "/")) { res.writeHead(403).end(); return; }
    const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
    res.writeHead(200, { "Content-Type": mime[extname(file)] ?? "application/octet-stream" }).end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const profile = await mkdtemp("/tmp/sb-w-");
const chromeBin = process.env.CHROME_BIN ?? (platform() === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
const chrome = spawn(chromeBin, ["--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank"], {
  env: { ...process.env, TMPDIR: profile, TMP: profile, TEMP: profile }, stdio: ["ignore", "ignore", "inherit"],
});
// Chrome's screencast frames: 8-bit RGB or RGBA, not interlaced.
const decodePng = png => {
  let width, height, channels;
  const data = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const chunk = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") [width, height, channels] = [chunk.readUInt32BE(0), chunk.readUInt32BE(4), chunk[9] === 6 ? 4 : 3];
    if (type === "IDAT") data.push(chunk);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0, from = 0; y < height; y++) {
    const filter = raw[from++];
    for (let at = y * stride, x = 0; x < stride; x++, at++, from++) {
      const left = x >= channels ? pixels[at - channels] : 0;
      const up = y ? pixels[at - stride] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const corner = y && x >= channels ? pixels[at - stride - channels] : 0;
        const [dl, du, dc] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
        predicted = dl <= du && dl <= dc ? left : du <= dc ? up : corner;
      }
      pixels[at] = raw[from] + predicted;
    }
  }
  return { width, height, channels, pixels };
};
// The tallest band, in rows, where the area shows only the page background.
const bareBand = ({ width, channels, pixels }, area, [red, green, blue]) => {
  let band = 0, tallest = 0;
  for (let y = area.top; y < area.bottom; y++) {
    let bare = true;
    for (let x = area.left; x < area.right && bare; x += 3) {
      const at = (y * width + x) * channels;
      bare = Math.abs(pixels[at] - red) <= 2 && Math.abs(pixels[at + 1] - green) <= 2 && Math.abs(pixels[at + 2] - blue) <= 2;
    }
    band = bare ? band + 1 : 0;
    tallest = Math.max(tallest, band);
  }
  return tallest;
};
let launchError;
const exited = new Promise(resolve => {
  chrome.once("error", error => { launchError = error; resolve(); });
  chrome.once("exit", resolve);
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const bounded = (promise, label, ms = 10000) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  })]).finally(() => clearTimeout(timer));
};
let ws;
try {
  console.log("items-list-smoke: starting Chrome (10s startup deadline)");
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    if (launchError) throw new Error(`Chrome failed to launch (${launchError.code})`);
    if (chrome.exitCode !== null || chrome.signalCode !== null) {
      throw new Error(`Chrome exited before startup (${chrome.signalCode ?? chrome.exitCode})`);
    }
    try { port = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); }
    catch { await sleep(100); }
  }
  assert.ok(port, "Chrome startup timed out after 10000ms: no DevTools port");
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(10000) })).json();
  ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await bounded(new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; }), "Chrome DevTools connection");
  let seq = 0;
  const pending = new Map();
  const errors = [];
  let frames = [];
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (!request) return;
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    } else if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails.text);
    else if (message.method === "Page.screencastFrame") {
      frames.push(message.params.data);
      send("Page.screencastFrameAck", { sessionId: message.params.sessionId }).catch(() => {});
    }
  };
  const send = (method, params = {}) => {
    const id = ++seq;
    return bounded(new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    }), `Chrome ${method}`).finally(() => pending.delete(id));
  };
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.equal(result.exceptionDetails, undefined, "layout probe must evaluate");
    return result.result.value;
  };
  await send("Runtime.enable");
  await send("Page.enable");
  const until = async (expression, label) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return;
      await sleep(50);
    }
    assert.fail(`${label} timed out`);
  };
  await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/#/items?from=${from}&to=${to}` });
  // A cold start opens the default tab whatever the link says.
  await until("!!document.querySelector('.view-chrome')", "app shell");
  await evaluate(`location.hash = '#/items?from=${from}&to=${to}'`);
  await until("!!document.querySelector('.items-page')", "Items page");
  // The list scrolls itself beside the detail pane; on a phone the page scrolls.
  await evaluate(`(() => {
    const list = () => document.querySelector('.items-list');
    window.scroller = () => getComputedStyle(list()).overflowY === 'visible' ? document.scrollingElement : list();
    const nextFrames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 30))));
    window.scrollItemsTo = async top => { scroller().scrollTop = top; await nextFrames(); };
    window.readItems = () => {
      const page = scroller() === document.scrollingElement;
      const box = list().getBoundingClientRect();
      const top = page ? Math.max(0, box.top) : box.top;
      const bottom = page ? Math.min(innerHeight, box.bottom) : box.bottom;
      const rows = [...list().querySelectorAll('.item-row')].map(row => {
        const r = row.getBoundingClientRect();
        return { title: row.querySelector('.item-row-title').textContent.trim().slice(0, 8), top: r.top, bottom: r.bottom };
      });
      const seen = rows.filter(row => row.bottom > top && row.top < bottom);
      let edge = top, blank = 0;
      for (const row of seen) { blank = Math.max(blank, row.top - edge); edge = row.bottom; }
      return { drawn: rows.length, seen: seen.map(row => row.title), blank: Math.max(blank, bottom - edge),
        firstTop: seen[0]?.top, top: scroller().scrollTop, end: scroller().scrollTop + scroller().clientHeight >= scroller().scrollHeight - 1 };
    };
  })()`);
  const read = () => evaluate("readItems()");
  const scrollTo = top => evaluate(`scrollItemsTo(${top})`);

  const all = Array.from({ length: COUNT }, (_, i) => titleOf(i));
  for (const { name, width, height, mobile } of [
    { name: "desktop", width: 1280, height: 900, mobile: false },
    { name: "phone", width: 390, height: 844, mobile: true },
  ]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    await evaluate(`location.hash = '#/items?from=${from}&to=${to}'`);
    await until("!!document.querySelector('.item-row')", `${name} items`);
    await scrollTo(0);
    let view = await read();
    assert.equal(view.seen[0], titleOf(0), `${name}: the newest item is first`);
    assert.ok(view.drawn < MAX_DRAWN, `${name}: draws only the cards near the viewport (${view.drawn} of ${COUNT})`);

    const walked = [];
    for (let step = 0; step < COUNT; step++) {
      for (const title of view.seen) if (walked.at(-1) !== title && !walked.slice(-20).includes(title)) walked.push(title);
      assert.ok(view.blank <= 12, `${name}: no blank space at ${view.top}px (${view.blank}px)`);
      assert.ok(view.drawn < MAX_DRAWN, `${name}: stays bounded at ${view.top}px (${view.drawn} cards)`);
      if (view.end) break;
      await scrollTo(view.top + 450);
      view = await read();
    }
    assert.deepEqual(walked, all, `${name}: scrolling shows every item once, in order`);
    if (mobile) {
      // The page scrolls here, so the list does not clip what sticks out of it.
      const { below, background } = await evaluate(`(() => {
        const box = document.querySelector('.items-list').getBoundingClientRect();
        return {
          below: { left: Math.ceil(box.left), right: Math.floor(box.right), top: Math.ceil(box.bottom), bottom: innerHeight },
          background: getComputedStyle(document.body).backgroundColor.match(/\\d+/g).map(Number),
        };
      })()`);
      const shot = await send("Page.captureScreenshot", { format: "png" });
      const height = below.bottom - below.top;
      assert.ok(height > 8, `${name}: the end of the list is in view (${height}px below it)`);
      assert.equal(bareBand(decodePng(Buffer.from(shot.data, "base64")), below, background), height, `${name}: nothing is drawn below the last card`);
    }

    // Every card builds its links with `new URL`, so the calls count drawn cards.
    // Drawing the old ones again on each scroll event leaves a fast fling empty.
    await scrollTo(10000);
    const redrawn = await evaluate(`(async () => {
      const NativeURL = window.URL;
      let calls = 0;
      window.URL = class extends NativeURL { constructor(...args) { super(...args); calls += 1; } };
      const drawn = () => [...document.querySelectorAll('.item-row')].map(row => row.dataset.itemId).join();
      const before = drawn();
      let steps = 0;
      for (; steps < 5; steps++) await scrollItemsTo(scroller().scrollTop + 2);
      window.URL = NativeURL;
      return { calls, sameCards: drawn() === before };
    })()`);
    assert.deepEqual(redrawn, { calls: 0, sameCards: true }, `${name}: a scroll without new cards draws no card again`);

    // A fast fling can show an area before its cards are drawn. Read it in the same
    // task as the scroll, in both directions: card outlines must fill it.
    const bare = await evaluate(`(async () => {
      const uncovered = () => {
        const page = scroller() === document.scrollingElement;
        const box = page ? { top: 0, bottom: innerHeight } : list().getBoundingClientRect();
        let edge = box.top;
        for (const el of list().querySelectorAll('.items-list-spacer, .item-row')) {
          const r = el.getBoundingClientRect();
          if (r.bottom <= edge || r.top >= box.bottom) continue;
          if (r.top - edge > 12) return r.top - edge;
          if (!el.matches('.item-row') && getComputedStyle(el).backgroundImage === 'none') return Math.min(r.bottom, box.bottom) - Math.max(r.top, edge);
          edge = r.bottom;
        }
        return Math.max(0, box.bottom - edge);
      };
      const list = () => document.querySelector('.items-list');
      const sizes = [];
      for (const top of [30000, 10000]) {
        scroller().scrollTop = top;
        sizes.push(uncovered());
        await scrollItemsTo(top);
      }
      return sizes;
    })()`);
    assert.ok(bare.every(px => px <= 12), `${name}: undrawn cards show as outlines during a fling (${bare}px bare)`);

    // A jump lands on cards that were measured or estimated; either way the
    // viewport is full and stays put through a selection and a data refresh.
    await scrollTo(20000);
    const before = await read();
    assert.ok(before.blank <= 12, `${name}: no blank space after a jump (${before.blank}px)`);
    const target = before.seen[1];
    await evaluate(`[...document.querySelectorAll('.item-row')].find(row => row.textContent.includes(${JSON.stringify(target)})).click()`);
    await until(`document.querySelector('.items-detail-title').textContent.includes(${JSON.stringify(target)})`, `${name} detail`);
    if (mobile) {
      await until("document.querySelector('.items-split').dataset.detailOpen === 'true'", "phone detail overlay");
      await evaluate("history.back()");
      await until("document.querySelector('.items-split').dataset.detailOpen === 'false'", "phone list");
    }
    const refresh = async (nextItems) => {
      fixture.items = nextItems;
      const loads = rangeLoads;
      await evaluate("document.querySelector('[aria-label=\"Refresh data\"]').click()");
      const deadline = Date.now() + 10000;
      while (rangeLoads === loads && Date.now() < deadline) await sleep(50);
      assert.ok(rangeLoads > loads, `${name}: refresh reloads the range`);
      await sleep(300);
    };
    await refresh(items);
    const after = await read();
    assert.equal(await evaluate("document.querySelector('.item-row-selected')?.textContent.includes(" + JSON.stringify(target) + ")"), true, `${name}: the selected card stays marked`);
    assert.deepEqual([after.seen, after.top, after.firstTop], [before.seen, before.top, before.firstTop], `${name}: selection and refresh keep the scroll position`);

    // New items above, and their removal, must not move the cards being read.
    for (const [change, nextItems] of [["40 new items", [...newItems, ...items]], ["40 removed items", items]]) {
      await refresh(nextItems);
      const moved = await read();
      assert.deepEqual(moved.seen, before.seen, `${name}: ${change} above keep the cards being read`);
      assert.ok(Math.abs(moved.firstTop - before.firstTop) <= 1, `${name}: ${change} move the first card by ${moved.firstTop - before.firstTop}px`);
    }
    // The browser scrolls without waiting for the page, so on a slow processor a
    // fling shows places the page has not painted. The DOM cannot tell: read the
    // frames the browser presented. A card and an outline differ from the page
    // background; the gap between two of them is 8px.
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 3, mobile });
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    for (const theme of ["night-owl", "paper"]) {
      const { area, background } = await evaluate(`(() => {
        document.documentElement.dataset.theme = "${theme}";
        const box = document.querySelector('.items-list').getBoundingClientRect();
        return {
          area: { left: Math.ceil(box.left) + 16, right: Math.floor(box.right) - 32, top: Math.ceil(Math.max(box.top, 80)), bottom: Math.floor(Math.min(box.bottom, innerHeight)) },
          background: getComputedStyle(document.body).backgroundColor.match(/\\d+/g).map(Number),
        };
      })()`);
      await scrollTo(20000);
      frames = [];
      await send("Emulation.setCPUThrottlingRate", { rate: 6 });
      await send("Page.startScreencast", { format: "png", maxWidth: width, maxHeight: height });
      const x = area.left + 100;
      const reach = (area.bottom - area.top) * 0.6;
      const reached = [];
      for (const direction of [-1, 1]) {
        for (let fling = 0; fling < 9; fling++) {
          const from = direction < 0 ? area.bottom - 40 : area.top + 40;
          const sent = [];
          const touch = (type, touchPoints) => sent.push(send("Input.dispatchTouchEvent", { type, touchPoints }));
          touch("touchStart", [{ x, y: from }]);
          for (let move = 1; move <= 5; move++) {
            await sleep(8);
            touch("touchMove", [{ x, y: Math.round(from + direction * reach * move / 5) }]);
          }
          touch("touchEnd", []);
          await Promise.all(sent);
          await sleep(60);
        }
        reached.push(await evaluate("scroller().scrollTop"));
      }
      await send("Page.stopScreencast");
      await send("Emulation.setCPUThrottlingRate", { rate: 1 });
      assert.ok(reached[0] > 25000 && reached[1] < reached[0] - 5000, `${name} ${theme}: the flings move the list (${reached})`);
      assert.ok(frames.length > 50, `${name} ${theme}: the browser presents the flings (${frames.length} frames)`);
      const bands = frames.map(data => bareBand(decodePng(Buffer.from(data, "base64")), area, background));
      const blank = bands.filter(px => px > 24);
      assert.equal(blank.length, 0, `${name} ${theme}: ${blank.length} of ${bands.length} fling frames show neither card nor outline (up to ${Math.max(...bands)}px)`);
      console.log(`items-list-smoke: ${name} ${theme}, no blank area in ${bands.length} fling frames`);
    }
    await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    console.log(`items-list-smoke: ${name}, ${walked.length} items in order, at most ${MAX_DRAWN} cards drawn`);
  }
  assert.deepEqual(errors, [], "Items must render without runtime exceptions");
} finally {
  ws?.close();
  chrome.kill();
  const forceKill = setTimeout(() => chrome.kill("SIGKILL"), 2000);
  try {
    await bounded(exited, "Chrome shutdown", 5000);
  } finally {
    clearTimeout(forceKill);
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
console.log("items-list-smoke PASS");
