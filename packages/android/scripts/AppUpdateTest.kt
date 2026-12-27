package com.sympoies.symphonyboard.android

import android.content.pm.PackageManager
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.ByteArrayOutputStream

class AppUpdateTest {
    private val apk = "abc".toByteArray()
    private val sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    private fun rejection(action: () -> Unit): String =
        assertThrows(UpdateRejected::class.java) { action() }.code

    @Test
    fun copiesAnApkWithTheAnnouncedSizeAndChecksum() {
        val output = ByteArrayOutputStream()
        ApkIntegrity.copyVerifiedApk(apk.inputStream(), output, apk.size.toLong(), sha256)
        assertArrayEquals(apk, output.toByteArray())
    }

    @Test
    fun refusesAChecksumMismatch() {
        val changed = "abd".toByteArray()
        assertEquals("sha256", rejection {
            ApkIntegrity.copyVerifiedApk(changed.inputStream(), ByteArrayOutputStream(), changed.size.toLong(), sha256)
        })
    }

    @Test
    fun refusesAShortOrOversizedDownload() {
        for (announced in listOf(2L, 4L)) {
            assertEquals("size", rejection {
                ApkIntegrity.copyVerifiedApk(apk.inputStream(), ByteArrayOutputStream(), announced, sha256)
            })
        }
    }

    @Test
    fun acceptsOnlyANewerApkFromTheInstalledSigner() {
        val installed = setOf("release-certificate")
        ApkIntegrity.requireTrustedUpgrade(1027021, 1027022, installed, installed)
        for (candidate in listOf(1027020L, 1027021L)) {
            assertEquals("downgrade", rejection {
                ApkIntegrity.requireTrustedUpgrade(1027021, candidate, installed, installed)
            })
        }
        for (signers in listOf(emptySet(), setOf("another-certificate"))) {
            assertEquals("signer", rejection {
                ApkIntegrity.requireTrustedUpgrade(1027021, 1027022, installed, signers)
            })
        }
    }

    @Test
    @Suppress("DEPRECATION")
    fun readsTheSignerOfADownloadedApkOnEverySupportedAndroid() {
        for (sdk in 24..36) {
            val flags = ApkIntegrity.signerFlags(sdk)
            // Android 9, 10 and the first 13 release collect an APK file's signer only for this flag.
            assertNotEquals("API $sdk", 0, flags and PackageManager.GET_SIGNATURES)
            // Android 9 and later: the app reads the signer from signingInfo, which needs this one.
            if (sdk >= 28) assertNotEquals("API $sdk", 0, flags and PackageManager.GET_SIGNING_CERTIFICATES)
        }
    }

    @Test
    fun downloadsOnlyAssetsOfThisRepository() {
        assertEquals(
            "https://github.com/sympoies/symphony-board/releases/download/v1.27.22/symphony-board-1.27.22-universal-release.apk",
            ApkIntegrity.downloadUrl("1.27.22", "symphony-board-1.27.22-universal-release.apk")
        )
        assertEquals("download", rejection { ApkIntegrity.downloadUrl("1.27.22", "../../other/app.apk") })
    }
}
