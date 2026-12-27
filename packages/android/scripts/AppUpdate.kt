package com.sympoies.symphonyboard.android

import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

private const val APK_TYPE = "application/vnd.android.package-archive"
private const val RELEASE_DOWNLOADS = "https://github.com/sympoies/symphony-board/releases/download"
private val PLAIN_NAME = Regex("[A-Za-z0-9.-]+")

/** [code] is one of the fixed codes the UI words (packages/ui/src/app-update.ts). */
internal class UpdateRejected(val code: String) : IOException()

/** The checks that decide whether a download may reach the installer. They use no Android API beyond constants, so they run on the JVM. */
internal object ApkIntegrity {
    fun downloadUrl(version: String, asset: String): String {
        if (!PLAIN_NAME.matches(version) || !PLAIN_NAME.matches(asset)) throw UpdateRejected("download")
        return "$RELEASE_DOWNLOADS/v$version/$asset"
    }

    fun copyVerifiedApk(input: InputStream, output: OutputStream, bytes: Long, sha256: String) {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            total += count
            if (total > bytes) throw UpdateRejected("size")
            digest.update(buffer, 0, count)
            output.write(buffer, 0, count)
        }
        if (total != bytes) throw UpdateRejected("size")
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (actual != sha256) throw UpdateRejected("sha256")
    }

    // GET_SIGNATURES is needed on every version: Android 9, 10 and the first 13 release read an APK
    // file's certificates only for that flag, and without them its signingInfo is null.
    @Suppress("DEPRECATION")
    fun signerFlags(sdk: Int): Int =
        if (sdk >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
        } else {
            PackageManager.GET_SIGNATURES
        }

    fun requireTrustedUpgrade(
        installedCode: Long,
        candidateCode: Long,
        installedSigners: Set<String>,
        candidateSigners: Set<String>
    ) {
        if (candidateCode <= installedCode) throw UpdateRejected("downgrade")
        if (installedSigners.isEmpty() || candidateSigners != installedSigners) throw UpdateRejected("signer")
    }
}

class AppUpdateFileProvider : FileProvider()

/** Downloads a release APK to private cache, verifies it, then hands it to Android's installer. */
class AppUpdate(private val activity: MainActivity) {
    private val cache get() = File(activity.cacheDir, "updates")
    private var webView: WebView? = null
    private var running = false
    private var installerOpen = false

    fun attach(view: WebView) {
        webView = view
        // The APK this version was installed from, left behind because the install stopped the app.
        if (!running) cache.deleteRecursively()
        view.addJavascriptInterface(this, "symphonyAndroidAppUpdate")
    }

    // A successful install stops the app and offers to open the new version, so coming back
    // from the installer means nothing was installed.
    fun onResume() {
        if (!installerOpen) return
        installerOpen = false
        cache.deleteRecursively()
        finish("installer-closed")
    }

    @JavascriptInterface
    fun install(version: String, asset: String, sha256: String, bytes: Long) {
        activity.runOnUiThread {
            if (running) return@runOnUiThread
            running = true
            if (!mayInstall()) {
                openInstallSettings()
                finish("permission")
                return@runOnUiThread
            }
            Thread {
                val failure = try {
                    download(version, asset, sha256, bytes)
                    null
                } catch (rejected: UpdateRejected) {
                    rejected.code
                } catch (_: Exception) {
                    "download"
                }
                activity.runOnUiThread {
                    if (failure == null) openInstaller() else finish(failure)
                }
            }.start()
        }
    }

    // Android 8 introduced per-source install permission.
    private fun mayInstall(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || activity.packageManager.canRequestPackageInstalls()

    private fun openInstallSettings() {
        try {
            activity.startActivity(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
            )
        } catch (_: Exception) {
            // No such screen on this device; the reported code still tells the user what to allow.
        }
    }

    private fun download(version: String, asset: String, sha256: String, bytes: Long) {
        val connection = URL(ApkIntegrity.downloadUrl(version, asset)).openConnection() as HttpURLConnection
        val apk = File(cache, "update.apk")
        try {
            connection.connectTimeout = 15_000
            connection.readTimeout = 30_000
            connection.setRequestProperty("Accept-Encoding", "identity")
            if (connection.responseCode != 200) throw UpdateRejected("download")
            if (!cache.isDirectory && !cache.mkdirs()) throw IOException("Cannot create the update cache")
            connection.inputStream.use { input ->
                apk.outputStream().use { output -> ApkIntegrity.copyVerifiedApk(input, output, bytes, sha256) }
            }
            verifyPackage(apk, version)
        } catch (failure: Exception) {
            apk.delete()
            throw failure
        } finally {
            connection.disconnect()
        }
    }

    @Suppress("DEPRECATION")
    private fun verifyPackage(apk: File, version: String) {
        val manager = activity.packageManager
        // Android 9 (API 28) introduced SigningInfo and the long version code.
        val modern = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
        val flags = ApkIntegrity.signerFlags(Build.VERSION.SDK_INT)
        val candidate = manager.getPackageArchiveInfo(apk.path, flags)
        val installed = manager.getPackageInfo(activity.packageName, flags)
        if (candidate == null || candidate.packageName != installed.packageName || candidate.versionName != version) {
            throw UpdateRejected("package")
        }

        fun code(info: PackageInfo) = if (modern) info.longVersionCode else info.versionCode.toLong()
        fun signers(info: PackageInfo): Set<String> =
            (if (modern) info.signingInfo?.apkContentsSigners else info.signatures)
                .orEmpty().mapTo(mutableSetOf()) { it.toCharsString() }

        ApkIntegrity.requireTrustedUpgrade(code(installed), code(candidate), signers(installed), signers(candidate))
    }

    @Suppress("DEPRECATION")
    private fun openInstaller() {
        try {
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", File(cache, "update.apk"))
            val intent = Intent(Intent.ACTION_INSTALL_PACKAGE)
                .setDataAndType(uri, APK_TYPE)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            val system = activity.packageManager.resolveActivity(
                intent, PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY
            )?.activityInfo ?: throw UpdateRejected("installer")
            intent.component = ComponentName(system.packageName, system.name)
            activity.startActivity(intent)
            installerOpen = true
        } catch (_: Exception) {
            cache.deleteRecursively()
            finish("installer")
        }
    }

    private fun finish(status: String) {
        running = false
        val detail = JSONObject().put("status", status)
        webView?.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('symphony-app-update-result',{detail:$detail}))", null
        )
    }
}
