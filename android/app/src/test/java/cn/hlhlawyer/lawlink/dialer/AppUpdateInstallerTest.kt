package cn.hlhlawyer.lawlink.dialer

import android.content.Context
import android.content.Intent
import android.provider.Settings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.File
import java.security.MessageDigest

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AppUpdateInstallerTest {
    private val context: Context
        get() = RuntimeEnvironment.getApplication()
    private val validUrl =
        "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk"
    private val validSha =
        "0123456789abcdef0123456789abcdef" +
            "0123456789abcdef0123456789abcdef"

    @Test
    fun `SHA256 不匹配时删除已下载文件`() {
        val file = updateFile().apply {
            writeBytes("corrupt-apk".toByteArray())
        }

        val error = assertThrows(AppUpdateException::class.java) {
            AppUpdateInstaller.verifyDownloadedFile(
                file = file,
                expectedSha256 = validSha,
                expectedLength = file.length(),
            )
        }

        assertEquals("UPDATE_HASH_MISMATCH", error.code)
        assertFalse(file.exists())
    }

    @Test
    fun `Content-Length 不匹配时删除下载文件`() {
        val file = updateFile()

        val error = assertThrows(AppUpdateException::class.java) {
            AppUpdateInstaller.writeDownloadToFile(
                input = ByteArrayInputStream("short".toByteArray()),
                declaredLength = 100,
                destination = file,
            )
        }

        assertEquals("UPDATE_LENGTH_MISMATCH", error.code)
        assertFalse(file.exists())
    }

    @Test
    fun `有效缓存文件产生 FileProvider URI 和系统安装 Intent`() {
        val payload = "valid-apk".toByteArray()
        val file = updateFile().apply { writeBytes(payload) }
        val sha = MessageDigest.getInstance("SHA-256")
            .digest(payload)
            .joinToString("") { "%02x".format(it) }

        AppUpdateInstaller.verifyDownloadedFile(
            file = file,
            expectedSha256 = sha,
            expectedLength = payload.size.toLong(),
        )
        val uri = AppUpdateInstaller.fileProviderUri(context, file)
        val intent = AppUpdateInstaller.installIntent(uri)

        assertEquals("content", uri.scheme)
        assertEquals(
            "${context.packageName}.fileprovider",
            uri.authority,
        )
        assertEquals(
            "/dialer_updates/lawlink-dialer-latest.apk",
            uri.path,
        )
        assertEquals(Intent.ACTION_VIEW, intent.action)
        assertEquals(
            "application/vnd.android.package-archive",
            intent.type,
        )
        assertEquals(uri, intent.data)
        assertTrue(
            (intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION) !=
                0,
        )
        assertNotNull(intent.clipData)
    }

    @Test
    fun `未知源权限缺失时不启动安装器而是打开本应用设置`() {
        assertEquals(
            UpdateInstallGate.OPEN_UNKNOWN_SOURCES_SETTINGS,
            AppUpdateInstaller.resolveInstallGate(
                canInstallPackages = false,
            ),
        )
        assertEquals(
            UpdateInstallGate.LAUNCH_INSTALLER,
            AppUpdateInstaller.resolveInstallGate(
                canInstallPackages = true,
            ),
        )

        val intent =
            AppUpdateInstaller.unknownSourcesSettingsIntent(context)
        assertEquals(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            intent.action,
        )
        assertEquals(
            "package:${context.packageName}",
            intent.dataString,
        )
    }

    @Test
    fun `只接受正式站精确 APK URL、小写 SHA 和更高版本号`() {
        val request = AppUpdateRequest.validate(
            apkUrl = validUrl,
            sha256 = validSha,
            versionCode = 4,
            currentVersionCode = 3,
        )

        assertEquals(validUrl, request.uri.toString())
        assertEquals(validSha, request.sha256)
        assertEquals(4, request.versionCode)

        val invalidUrls = listOf(
            "http://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
            "https://evil.example/downloads/lawlink-dialer-latest.apk",
            "https://lawlink.hlhlawyer.cn.evil.example/downloads/lawlink-dialer-latest.apk",
            "https://user@lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
            "https://lawlink.hlhlawyer.cn:444/downloads/lawlink-dialer-latest.apk",
            "https://lawlink.hlhlawyer.cn/downloads/../lawlink-dialer-latest.apk",
            "https://lawlink.hlhlawyer.cn/downloads/%2e%2e/lawlink-dialer-latest.apk",
            "$validUrl?redirect=https://evil.example",
            "$validUrl#fragment",
        )
        for (url in invalidUrls) {
            val error = assertThrows(AppUpdateException::class.java) {
                AppUpdateRequest.validate(
                    apkUrl = url,
                    sha256 = validSha,
                    versionCode = 4,
                    currentVersionCode = 3,
                )
            }
            assertEquals("INVALID_UPDATE_URL", error.code)
        }

        for (sha in listOf(validSha.uppercase(), validSha.dropLast(1))) {
            val error = assertThrows(AppUpdateException::class.java) {
                AppUpdateRequest.validate(
                    apkUrl = validUrl,
                    sha256 = sha,
                    versionCode = 4,
                    currentVersionCode = 3,
                )
            }
            assertEquals("INVALID_UPDATE_SHA256", error.code)
        }

        for (versionCode in listOf(0, 3)) {
            val error = assertThrows(AppUpdateException::class.java) {
                AppUpdateRequest.validate(
                    apkUrl = validUrl,
                    sha256 = validSha,
                    versionCode = versionCode,
                    currentVersionCode = 3,
                )
            }
            assertEquals("UPDATE_NOT_NEWER", error.code)
        }
    }

    @Test
    fun `FileProvider 拒绝缓存更新目录之外的文件`() {
        val outside = File(context.cacheDir, "private.apk").apply {
            writeBytes("private".toByteArray())
        }

        val error = assertThrows(AppUpdateException::class.java) {
            AppUpdateInstaller.fileProviderUri(context, outside)
        }

        assertEquals("INVALID_UPDATE_PATH", error.code)
    }

    @Test
    fun `清单和文件路径只暴露更新缓存且保留系统人工安装确认`() {
        val manifest = readMainFile("AndroidManifest.xml")
        val filePaths = readMainFile("res/xml/file_paths.xml")
        val installer = readMainFile(
            "java/cn/hlhlawyer/lawlink/dialer/AppUpdateInstaller.kt",
        )

        assertTrue(
            manifest.contains(
                "android.permission.REQUEST_INSTALL_PACKAGES",
            ),
        )
        assertTrue(
            filePaths.contains(
                "<cache-path name=\"dialer_updates\" path=\"updates\"",
            ),
        )
        assertFalse(
            filePaths.contains(
                "<cache-path name=\"my_cache_images\" path=\".\"",
            ),
        )
        assertTrue(installer.contains("Intent.ACTION_VIEW"))
        assertTrue(
            installer.contains(
                "application/vnd.android.package-archive",
            ),
        )
        assertFalse(installer.contains("ACTION_INSTALL_PACKAGE"))
        assertFalse(installer.contains("Runtime.getRuntime"))
        assertFalse(installer.contains("pm install"))
    }

    @Test
    fun `插件入口再次校验输入并转发下载进度`() {
        val plugin = readMainFile(
            "java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt",
        )
        val mobileApp = readRootFile("src/mobile/dialer/app.js")

        assertTrue(
            plugin.contains("fun downloadAndInstallUpdate("),
        )
        assertTrue(
            plugin.contains("AppUpdateRequest.fromPayload("),
        )
        assertTrue(
            plugin.contains(
                "notifyListeners(\"updateProgress\", payload)",
            ),
        )
        assertTrue(
            mobileApp.contains(
                "nativePlugin.downloadAndInstallUpdate({",
            ),
        )
        assertTrue(
            mobileApp.contains(
                "nativePlugin.addListener(",
            ),
        )
    }

    private fun updateFile(): File {
        val directory = File(context.cacheDir, "updates")
        assertTrue(directory.exists() || directory.mkdirs())
        return File(directory, "lawlink-dialer-latest.apk")
    }

    private fun readMainFile(relativePath: String): String {
        val candidates = listOf(
            File("src/main/$relativePath"),
            File("android/app/src/main/$relativePath"),
        )
        return candidates
            .firstOrNull { it.isFile }
            ?.readText()
            ?: error("Missing Android source: $relativePath")
    }

    private fun readRootFile(relativePath: String): String {
        val candidates = listOf(
            File(relativePath),
            File("../$relativePath"),
            File("../../$relativePath"),
        )
        return candidates
            .firstOrNull { it.isFile }
            ?.readText()
            ?: error("Missing project file: $relativePath")
    }
}
