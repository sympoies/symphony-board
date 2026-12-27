import { test } from "node:test";
import assert from "node:assert/strict";
import { injectUpdateManifest } from "../packages/android/scripts/lib/android-update.mjs";

// The shape `tauri android init` generates, reduced to the elements the injection anchors on.
const GENERATED = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:label="@string/app_name">
        <provider android:name="androidx.core.content.FileProvider" />
    </application>
</manifest>
`;

test("the generated manifest lets the app hand a verified APK to Android's installer", () => {
  const manifest = injectUpdateManifest(GENERATED);
  assert.match(manifest, /<uses-permission android:name="android\.permission\.REQUEST_INSTALL_PACKAGES" \/>\s+<application/);
  assert.match(manifest, /android:name="\.AppUpdateFileProvider"\s+android:authorities="\$\{applicationId\}\.updates"\s+android:exported="false"/);
  assert.match(manifest, /android\.intent\.action\.INSTALL_PACKAGE[\s\S]*<\/queries>\s*<\/manifest>/);
});

test("preparing the same generated project again does not duplicate the entries", () => {
  const once = injectUpdateManifest(GENERATED);
  assert.equal(injectUpdateManifest(once), once);
});

test("an unexpected manifest fails the build instead of shipping without the updater", () => {
  assert.throws(() => injectUpdateManifest("<manifest></manifest>"), /<application/);
});
