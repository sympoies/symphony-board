// Drive the in-app update notice in the production bundle: an installed desktop client is
// offered a newer release, a refused checksum is reported, and the app stays usable.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { platform } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  try {
    const body = await readFile(join(dist, path === "/" ? "index.html" : path));
    res.writeHead(200, { "Content-Type": mime[extname(path) || ".html"] ?? "application/octet-stream" }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const asset = "Symphony-Board-v999.0.0-macos-arm64-unsigned.zip";
const release = {
  tag_name: "v999.0.0",
  assets: [{ name: asset, size: 100, state: "uploaded", digest: `sha256:${"a".repeat(64)}` }],
};

// Stands in for the Tauri shell: GitHub's release answer over plugin-http, and an install
// command that refuses the download the way the native updater does.
function fakeShell(latestRelease) {
  const bodies = new Map();
  const urls = new Map();
  let nextId = 0;
  window.installCalls = [];
  window.__TAURI_INTERNALS__ = {
    async invoke(command, args, options) {
      if (command === "install_app_update") {
        window.installCalls.push(args);
        throw "sha256";
      }
      if (command === "plugin:http|fetch") {
        urls.set(++nextId, JSON.parse(decodeURIComponent(options.headers["client-config"])).url);
        return nextId;
      }
      if (command === "plugin:http|fetch_send") {
        const url = urls.get(args.rid);
        const found = url === "https://api.github.com/repos/sympoies/symphony-board/releases/latest";
        bodies.set(args.rid, found ? [...new TextEncoder().encode(JSON.stringify(latestRelease)), 0] : [1]);
        return { status: found ? 200 : 404, statusText: "", url, headers: [], rid: args.rid };
      }
      if (command === "plugin:http|fetch_read_body") {
        const chunk = bodies.get(args.rid);
        bodies.set(args.rid, [1]); // A trailing 1 ends the body.
        return chunk;
      }
      return null;
    },
  };
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN ?? (platform() === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome"),
});
try {
  for (const viewport of [{ width: 1440, height: 960 }, { width: 384, height: 854 }]) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(fakeShell, release);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);

    const notice = page.getByRole("region", { name: "App update" });
    await notice.getByText("Version 999.0.0 is available").waitFor();
    await notice.getByRole("button", { name: "Update and restart" }).click();
    await notice.getByRole("alert").getByText("its checksum does not match the release").waitFor();
    assert.deepEqual(await page.evaluate(() => window.installCalls), [
      { update: { version: "999.0.0", asset, sha256: "a".repeat(64), bytes: 100 } },
    ]);
    const box = await notice.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height,
      `${viewport.width}px: the notice must stay on screen (${JSON.stringify(box)})`);
    if (process.env.SMOKE_SCREENSHOT_DIR) {
      await page.screenshot({ path: join(process.env.SMOKE_SCREENSHOT_DIR, `app-update-${viewport.width}.png`) });
    }

    await notice.getByRole("button", { name: "Later" }).click();
    await notice.waitFor({ state: "detached" });
    assert.deepEqual(errors, [], "the notice must not raise page errors");
    await page.close();
    console.log(`app-update-smoke: ${viewport.width}px PASS`);
  }
} finally {
  await browser.close();
  server.close();
}
