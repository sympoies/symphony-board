import { test } from "node:test";
import assert from "node:assert/strict";
import { availableUpdate, installUpdate, isNewerVersion, updateClient, updateFailureMessage } from "../src/app-update.ts";

const SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

// The fields this client reads from GET /repos/{owner}/{repo}/releases/latest.
function release(version: string, overrides: Record<string, unknown> = {}) {
  const asset = (name: string, size: number) => ({ name, size, state: "uploaded", digest: `sha256:${SHA256}`, ...overrides });
  return {
    tag_name: `v${version}`,
    assets: [
      asset(`SHA256SUMS-v${version}-macos-arm64.txt`, 241),
      asset(`symphony-board-${version}-universal-release.apk`, 300),
      asset(`Symphony-Board-Standalone-v${version}-macos-arm64-unsigned.zip`, 200),
      asset(`Symphony-Board-v${version}-macos-arm64-unsigned.zip`, 100),
    ],
  };
}

test("isNewerVersion compares numerically and never offers the same, an older or a pre-release version", () => {
  assert.equal(isNewerVersion("1.27.22", "1.27.21"), true);
  assert.equal(isNewerVersion("1.27.10", "1.27.9"), true);
  assert.equal(isNewerVersion("2.0.0", "1.99.99"), true);
  assert.equal(isNewerVersion("1.27.21", "1.27.21"), false);
  assert.equal(isNewerVersion("1.27.9", "1.27.10"), false);
  assert.equal(isNewerVersion("1.99.99", "2.0.0"), false);
  assert.equal(isNewerVersion("1.28.0", "1.28.0-rc.1"), true);
  assert.equal(isNewerVersion("1.28.0-rc.1", "1.27.21"), false);
  assert.equal(isNewerVersion("1.28.0", "Unavailable"), false);
});

test("each installed client is offered its own asset of a newer release", () => {
  const offered = (client: "desktop" | "standalone" | "android") => availableUpdate(release("1.27.22"), client, "1.27.21");
  assert.deepEqual(offered("desktop"), {
    version: "1.27.22", asset: "Symphony-Board-v1.27.22-macos-arm64-unsigned.zip", sha256: SHA256, bytes: 100,
  });
  assert.equal(offered("standalone")?.asset, "Symphony-Board-Standalone-v1.27.22-macos-arm64-unsigned.zip");
  assert.equal(offered("android")?.asset, "symphony-board-1.27.22-universal-release.apk");
});

test("a release without a complete, checksummed asset is not offered yet", () => {
  const offered = (value: unknown) => availableUpdate(value, "android", "1.27.21");
  assert.equal(offered({ tag_name: "v1.27.22", assets: [] }), null);
  assert.equal(offered(release("1.27.22", { state: "starter" })), null);
  assert.equal(offered(release("1.27.22", { digest: null })), null);
  assert.equal(offered(release("1.27.21")), null);
  assert.equal(offered({ message: "API rate limit exceeded" }), null);
});

test("the browser deployment never self-updates", () => {
  assert.equal(updateClient(null, false), null);
  assert.equal(updateClient(null, true), "desktop");
  assert.equal(updateClient("standalone", true), "standalone");
  assert.equal(updateClient("android", true), "android");
});

test("an Android checksum refusal reaches the user", async (t) => {
  const host = new EventTarget() as unknown as Window;
  const calls: unknown[][] = [];
  host.symphonyAndroidAppUpdate = {
    install: (...args) => {
      calls.push(args);
      host.dispatchEvent(new CustomEvent("symphony-app-update-result", { detail: { status: "sha256" } }));
    },
  };
  Object.defineProperty(globalThis, "window", { value: host, configurable: true });
  t.after(() => { delete (globalThis as { window?: unknown }).window; });

  const update = availableUpdate(release("1.27.22"), "android", "1.27.21");
  assert.ok(update);
  const code = await installUpdate("android", update);
  assert.deepEqual(calls, [["1.27.22", "symphony-board-1.27.22-universal-release.apk", SHA256, 300]]);
  assert.equal(code, "sha256");
  assert.match(updateFailureMessage("sha256"), /refused: its checksum does not match/);
});
