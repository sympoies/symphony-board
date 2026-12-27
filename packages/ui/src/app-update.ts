// In-app update for the installed Tauri clients. GitHub's release API already publishes the
// version plus each asset's name, size and SHA-256, so the UI only decides whether the latest
// release is newer and carries this client's asset. The native shell downloads it, verifies it
// and installs it, and answers with a fixed code when it refuses.

import { appFetch } from "./runtime.ts";

const LATEST_RELEASE_URL = "https://api.github.com/repos/sympoies/symphony-board/releases/latest";
const ANDROID_RESULT_EVENT = "symphony-app-update-result";

export type UpdateClient = "desktop" | "standalone" | "android";

export interface AppUpdate {
  version: string;
  asset: string;
  sha256: string;
  bytes: number;
}

declare global {
  interface Window {
    symphonyAndroidAppUpdate?: {
      install(version: string, asset: string, sha256: string, bytes: number): void;
    };
  }
}

// These names are written by scripts/package-desktop-release.sh and release-apk.yml.
const ASSET_NAMES: Record<UpdateClient, (version: string) => string> = {
  desktop: (version) => `Symphony-Board-v${version}-macos-arm64-unsigned.zip`,
  standalone: (version) => `Symphony-Board-Standalone-v${version}-macos-arm64-unsigned.zip`,
  android: (version) => `symphony-board-${version}-universal-release.apk`,
};

// The browser deployment is updated with its server, so it never offers one.
export function updateClient(clientKind: string | null, tauri: boolean): UpdateClient | null {
  if (!tauri) return null;
  if (clientKind === null) return "desktop";
  return clientKind === "standalone" || clientKind === "android" ? clientKind : null;
}

// Only a stable release is ever offered. An installed pre-release is older than its own release.
export function isNewerVersion(candidate: string, installed: string): boolean {
  const next = /^(\d+)\.(\d+)\.(\d+)$/.exec(candidate);
  const current = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(installed);
  if (!next || !current) return false;
  for (let part = 1; part <= 3; part++) {
    const difference = Number(next[part]) - Number(current[part]);
    if (difference !== 0) return difference > 0;
  }
  return current[4] !== undefined;
}

// Null also covers a release whose asset is still being built: assets arrive after publication.
export function availableUpdate(release: unknown, client: UpdateClient, installed: string): AppUpdate | null {
  const { tag_name: tag, assets } = (release ?? {}) as { tag_name?: unknown; assets?: unknown };
  if (typeof tag !== "string" || !tag.startsWith("v") || !Array.isArray(assets)) return null;
  const version = tag.slice(1);
  if (!isNewerVersion(version, installed)) return null;
  const name = ASSET_NAMES[client](version);
  const asset = assets.find((entry) => entry?.name === name && entry.state === "uploaded");
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(String(asset?.digest))?.[1];
  if (!sha256 || !Number.isSafeInteger(asset.size) || asset.size <= 0) return null;
  return { version, asset: name, sha256, bytes: asset.size };
}

// A background check that fails (offline, rate-limited) stays silent; the next one retries.
export async function checkForUpdate(client: UpdateClient, installed: string): Promise<AppUpdate | null> {
  try {
    const response = await appFetch(LATEST_RELEASE_URL, {
      headers: { Accept: "application/vnd.github+json" },
      connectTimeout: 15_000,
    });
    return response.ok ? availableUpdate(await response.json(), client, installed) : null;
  } catch {
    return null;
  }
}

// Resolves with the refusal code, or null once the desktop app is about to relaunch. Android
// replaces the running app instead, so there a successful install never resolves.
export async function installUpdate(client: UpdateClient, update: AppUpdate): Promise<string | null> {
  if (client !== "android") {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      await invoke("install_app_update", { update });
      return null;
    } catch (code) {
      return String(code);
    }
  }
  const bridge = window.symphonyAndroidAppUpdate;
  if (!bridge) return "installer";
  return new Promise((resolve) => {
    window.addEventListener(
      ANDROID_RESULT_EVENT,
      (event) => resolve((event as CustomEvent<{ status: string }>).detail.status),
      { once: true },
    );
    bridge.install(update.version, update.asset, update.sha256, update.bytes);
  });
}

const FAILURES: Record<string, string> = {
  download: "The update could not be downloaded.",
  size: "The update was refused: the download has the wrong size.",
  sha256: "The update was refused: its checksum does not match the release.",
  install: "The app could not be replaced. Move it to a folder you can write to, or install the release by hand.",
  package: "The update was refused: the APK is not this app and version.",
  downgrade: "The update was refused: the APK is not newer than this app.",
  signer: "The update was refused: the APK is signed with a different key.",
  permission: "Allow Symphony Board to install unknown apps in Android settings, then update again.",
  installer: "Android’s installer could not be opened.",
  "installer-closed": "The update was not installed.",
};

export function updateFailureMessage(code: string): string {
  return FAILURES[code] ?? "The update failed.";
}
