// Manifest entries for the in-app updater (../AppUpdate.kt): the permission to ask
// Android's installer for an install, the provider that hands it the verified APK, and
// the package-visibility query that finds it. The generated project survives between
// builds, so a manifest that already has them is returned unchanged.
const MARKER = 'android:name=".AppUpdateFileProvider"';

export function injectUpdateManifest(manifest) {
  if (manifest.includes(MARKER)) return manifest;
  for (const anchor of ["<application", "</application>", "</manifest>"]) {
    if (!manifest.includes(anchor)) throw new Error(`Generated AndroidManifest.xml has no ${anchor}`);
  }
  return manifest
    .replace(
      /^[ \t]*<application/m,
      '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />\n\n    <application',
    )
    .replace(
      /[ \t]*<\/application>/,
      `        <provider
            ${MARKER}
            android:authorities="\${applicationId}.updates"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/update_file_paths" />
        </provider>
    </application>`,
    )
    .replace(
      "</manifest>",
      `    <queries>
        <intent>
            <action android:name="android.intent.action.INSTALL_PACKAGE" />
            <data android:mimeType="application/vnd.android.package-archive" />
        </intent>
    </queries>
</manifest>`,
    );
}
