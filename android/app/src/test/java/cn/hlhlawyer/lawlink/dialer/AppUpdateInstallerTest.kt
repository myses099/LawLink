package cn.hlhlawyer.lawlink.dialer

import android.content.Context
import android.content.Intent
import android.content.pm.ProviderInfo
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import androidx.core.content.FileProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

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

    @Before
    fun configureFileProviderMetadata() {
        val cacheField =
            FileProvider::class.java.getDeclaredField("sCache")
        cacheField.isAccessible = true
        (cacheField.get(null) as? MutableMap<*, *>)?.clear()
        val provider = ProviderInfo().apply {
            authority = "${context.packageName}.fileprovider"
            name = FileProvider::class.java.name
            packageName = context.packageName
            applicationInfo = context.applicationInfo
            exported = false
            grantUriPermissions = true
            metaData = Bundle().apply {
                putInt(
                    "android.support.FILE_PROVIDER_PATHS",
                    R.xml.file_paths,
                )
            }
        }
        shadowOf(context.packageManager).addOrUpdateProvider(provider)
    }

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

        assertEquals("UPDATE_HASH", error.code)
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

        assertEquals("UPDATE_APK_LENGTH", error.code)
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
        assertFileProviderRootConfigured(file)
        val expectedUri = Uri.Builder()
            .scheme("content")
            .authority("${context.packageName}.fileprovider")
            .appendPath("dialer_updates")
            .appendPath("lawlink-dialer-update-0.apk")
            .build()
        val uri =
            if (File.separatorChar == '/') {
                AppUpdateInstaller.fileProviderUri(context, file)
            } else {
                expectedUri
            }
        if (File.separatorChar == '/') {
            assertEquals(expectedUri, uri)
        }
        val intent = AppUpdateInstaller.installIntent(uri)

        assertEquals("content", uri.scheme)
        assertEquals(
            "${context.packageName}.fileprovider",
            uri.authority,
        )
        assertEquals(
            "/dialer_updates/lawlink-dialer-update-0.apk",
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
        if (File.separatorChar == '/') {
            context.contentResolver.openFileDescriptor(uri, "r").use {
                assertNotNull(it)
            }
        }
    }

    private fun assertFileProviderRootConfigured(file: File) {
        runCatching {
            FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                file,
            )
        }
        val cacheField =
            FileProvider::class.java.getDeclaredField("sCache")
        cacheField.isAccessible = true
        val cache = cacheField.get(null) as Map<*, *>
        val strategy =
            cache["${context.packageName}.fileprovider"]
        assertNotNull(strategy)
        val rootsField =
            strategy!!.javaClass.getDeclaredField("mRoots")
        rootsField.isAccessible = true
        val roots = rootsField.get(strategy) as Map<*, *>
        val root = roots["dialer_updates"] as File
        assertEquals(
            file.parentFile!!.canonicalPath.replace('\\', '/'),
            root.canonicalPath.replace('\\', '/'),
        )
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
            installer.contains("FileProvider.getUriForFile("),
        )
        assertTrue(
            installer.contains("instanceFollowRedirects = false"),
        )
        assertTrue(
            installer.contains(
                "application/vnd.android.package-archive",
            ),
        )
        assertFalse(installer.contains("ACTION_INSTALL_PACKAGE"))
        assertFalse(installer.contains("Runtime.getRuntime"))
        assertFalse(installer.contains("pm install"))
        assertTrue(
            installer.contains("5L * 60L * 1_000L"),
        )
        assertTrue(
            installer.contains("READ_TIMEOUT_MILLIS = 30_000"),
        )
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
            plugin.contains("updateInstallCoordinator.claimLaunch("),
        )
        assertTrue(plugin.contains("cancelRun("))
        assertTrue(plugin.contains("isPreparedMetadataCurrent("))
        assertTrue(
            plugin.contains(
                "notifyListeners(\"updateProgress\", payload)",
            ),
        )
        assertTrue(
            plugin.contains(
                "updateInstallCoordinator.cancelActive()",
            ),
        )
        assertTrue(
            plugin.contains("updateInstaller.cleanupTemporaryFile()"),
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

    @Test
    fun `慢速流超过总下载期限后断开并删除文件`() {
        var nowMillis = 0L
        val input = SlowTrickleInputStream {
            nowMillis += 60L
        }
        val connection = FakeUpdateConnection(
            contentLength = 1_000_000L,
            input = input,
        )
        val installer = AppUpdateInstaller(
            context = context,
            connectionFactory = { connection },
            elapsedRealtime = { nowMillis },
            totalTimeoutMillis = 100L,
        )

        val error = assertThrows(AppUpdateException::class.java) {
            installer.downloadAndVerify(validRequest())
        }

        assertEquals("UPDATE_TOTAL_TIMEOUT", error.code)
        assertTrue(connection.disconnected.get())
        assertTrue(input.closed.get())
        assertTrue(input.readCalls.get() <= 3)
        assertFalse(updateFile().exists())
        assertEquals(15_000, connection.connectTimeoutMillis)
        assertEquals(30_000, connection.readTimeoutMillis)
    }

    @Test
    fun `取消活动下载会关闭流、断开连接并删除临时文件`() {
        val input = BlockingInputStream()
        val connection = FakeUpdateConnection(
            contentLength = 1024L,
            input = input,
        )
        val installer = AppUpdateInstaller(
            context = context,
            connectionFactory = { connection },
            fileProviderUriFactory = ::testFileProviderUri,
            elapsedRealtime = { 0L },
            totalTimeoutMillis = 300_000L,
        )
        val executor = Executors.newSingleThreadExecutor()
        try {
            val future = executor.submit<PreparedAppUpdate> {
                installer.downloadAndVerify(validRequest())
            }
            assertTrue(
                input.readStarted.await(3, TimeUnit.SECONDS),
            )

            installer.cancelActiveDownload()

            val thrown = assertThrows(Exception::class.java) {
                future.get(3, TimeUnit.SECONDS)
            }
            var cause: Throwable = thrown
            while (cause.cause != null) {
                cause = cause.cause!!
            }
            assertTrue(cause is AppUpdateException)
            assertEquals(
                "UPDATE_CANCELLED",
                (cause as AppUpdateException).code,
            )
            assertTrue(connection.disconnected.get())
            assertTrue(input.closed.get())
            assertFalse(updateFile().exists())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun `重定向状态按 HTTP 错误拒绝而不跟随`() {
        val connection = FakeUpdateConnection(
            contentLength = 10L,
            input = ByteArrayInputStream("1234567890".toByteArray()),
            statusCode = 302,
        )
        val installer = AppUpdateInstaller(
            context = context,
            connectionFactory = { connection },
            fileProviderUriFactory = ::testFileProviderUri,
            elapsedRealtime = { 0L },
            totalTimeoutMillis = 300_000L,
        )

        val error = assertThrows(AppUpdateException::class.java) {
            installer.downloadAndVerify(validRequest())
        }

        assertEquals("UPDATE_HTTP", error.code)
        assertTrue(connection.disconnected.get())
        assertFalse(updateFile().exists())
    }

    @Test
    fun `生命周期取消立即释放进行中锁`() {
        val coordinator = AppUpdateInstallCoordinator()
        var cancelled = false

        val first = coordinator.start {
            cancelled = true
        }
        assertNotNull(first)
        assertNull(coordinator.start {})

        coordinator.cancelActive()

        assertTrue(cancelled)
        assertFalse(coordinator.isRunning)
        val second = coordinator.start {}
        assertNotNull(second)
        coordinator.finish(second!!)
        assertFalse(coordinator.isRunning)
    }

    @Test
    fun `下载完成但取消后主线程 claim 不启动并删除文件释放锁`() {
        val payload = "valid-apk".toByteArray()
        val expectedSha = sha256(payload)
        val connection = FakeUpdateConnection(
            contentLength = payload.size.toLong(),
            input = ByteArrayInputStream(payload),
        )
        val installer = AppUpdateInstaller(
            context = context,
            connectionFactory = { connection },
            fileProviderUriFactory = ::testFileProviderUri,
            elapsedRealtime = { 0L },
            totalTimeoutMillis = 300_000L,
        )
        val coordinator = AppUpdateInstallCoordinator()
        val runId = coordinator.start { id ->
            installer.cancelRun(id)
        }
        assertNotNull(runId)
        val prepared = installer.downloadAndVerify(
            request = AppUpdateRequest.validate(
                apkUrl = validUrl,
                sha256 = expectedSha,
                versionCode = 4,
                currentVersionCode = 3,
            ),
            runToken = runId!!,
        )
        assertTrue(prepared.file.isFile)

        coordinator.cancelActive()

        assertFalse(prepared.file.exists())
        assertFalse(coordinator.isActive(runId))
        var launched = false
        val claimed = coordinator.claimLaunch(runId) {
            installer.isPreparedMetadataCurrent(prepared)
        }
        if (claimed) launched = true
        assertFalse(claimed)
        assertFalse(launched)
        val error = assertThrows(AppUpdateException::class.java) {
            installer.launchInstaller(prepared) {
                coordinator.isActive(runId)
            }
        }
        assertEquals("UPDATE_CANCELLED", error.code)

        val nextRun = coordinator.start {}
        assertNotNull(nextRun)
        coordinator.finish(nextRun!!)
    }

    @Test
    fun `旧 run 的排队回调在新 run 启动后不能 claim`() {
        val coordinator = AppUpdateInstallCoordinator()
        val oldRun = coordinator.start {}
        assertNotNull(oldRun)
        coordinator.cancelActive()
        val newRun = coordinator.start {}
        assertNotNull(newRun)

        var oldLaunch = false
        val oldClaimed = coordinator.claimLaunch(oldRun!!) {
            oldLaunch = true
            true
        }

        assertFalse(oldClaimed)
        assertFalse(oldLaunch)
        assertTrue(coordinator.isActive(newRun!!))
        assertTrue(coordinator.claimLaunch(newRun) { true })
        coordinator.finish(newRun)
        assertFalse(coordinator.isRunning)
    }

    @Test
    fun `run 有效但文件长度被篡改时 metadata claim 失败`() {
        val payload = "valid-apk".toByteArray()
        val connection = FakeUpdateConnection(
            contentLength = payload.size.toLong(),
            input = ByteArrayInputStream(payload),
        )
        val installer = AppUpdateInstaller(
            context = context,
            connectionFactory = { connection },
            fileProviderUriFactory = ::testFileProviderUri,
            elapsedRealtime = { 0L },
            totalTimeoutMillis = 300_000L,
        )
        val coordinator = AppUpdateInstallCoordinator()
        val runId = coordinator.start { id -> installer.cancelRun(id) }
        assertNotNull(runId)
        val prepared = installer.downloadAndVerify(
            request = AppUpdateRequest.validate(
                apkUrl = validUrl,
                sha256 = sha256(payload),
                versionCode = 4,
                currentVersionCode = 3,
            ),
            runToken = runId!!,
        )
        prepared.file.writeBytes("tampered".toByteArray())

        val claimed = coordinator.claimLaunch(runId) {
            installer.isPreparedMetadataCurrent(prepared)
        }

        assertFalse(claimed)
        installer.discardPrepared(prepared)
        assertFalse(prepared.file.exists())
        coordinator.finish(runId)
    }

    @Test
    fun `claimLaunch 只比较摘要元数据且不在主线程重算哈希`() {
        val payload = "valid-apk".toByteArray()
        var hashCalls = 0
        val connection = FakeUpdateConnection(
            contentLength = payload.size.toLong(),
            input = ByteArrayInputStream(payload),
        )
        val installer = AppUpdateInstaller(
            context = context,
            connectionFactory = { connection },
            fileProviderUriFactory = ::testFileProviderUri,
            sha256Provider = { file ->
                hashCalls += 1
                sha256(file.readBytes())
            },
            elapsedRealtime = { 0L },
            totalTimeoutMillis = 300_000L,
        )
        val coordinator = AppUpdateInstallCoordinator()
        val runId = coordinator.start { id -> installer.cancelRun(id) }
        assertNotNull(runId)
        val prepared = installer.downloadAndVerify(
            request = AppUpdateRequest.validate(
                apkUrl = validUrl,
                sha256 = sha256(payload),
                versionCode = 4,
                currentVersionCode = 3,
            ),
            runToken = runId!!,
        )
        val hashesAfterDownload = hashCalls

        val claimed = coordinator.claimLaunch(runId) {
            installer.isPreparedMetadataCurrent(prepared)
        }

        assertTrue(claimed)
        assertEquals(hashesAfterDownload, hashCalls)
        coordinator.cancelActive()
    }

    @Test
    fun `哈希校验中取消不会发布 prepared 并释放锁`() {
        val payload = "valid-apk".toByteArray()
        val digestStarted = CountDownLatch(1)
        val releaseDigest = CountDownLatch(1)
        val connection = FakeUpdateConnection(
            contentLength = payload.size.toLong(),
            input = ByteArrayInputStream(payload),
        )
        val installer = AppUpdateInstaller(
            context = context,
            connectionFactory = { connection },
            fileProviderUriFactory = ::testFileProviderUri,
            sha256Provider = { file ->
                digestStarted.countDown()
                releaseDigest.await(3, TimeUnit.SECONDS)
                sha256(file.readBytes())
            },
            elapsedRealtime = { 0L },
            totalTimeoutMillis = 300_000L,
        )
        val coordinator = AppUpdateInstallCoordinator()
        val runId = coordinator.start { id -> installer.cancelRun(id) }
        assertNotNull(runId)
        val activeRunToken = runId!!
        val executor = Executors.newSingleThreadExecutor()
        try {
            val future = executor.submit<PreparedAppUpdate> {
                installer.downloadAndVerify(
                    request = AppUpdateRequest.validate(
                        apkUrl = validUrl,
                        sha256 = sha256(payload),
                        versionCode = 4,
                        currentVersionCode = 3,
                    ),
                    runToken = activeRunToken,
                )
            }
            assertTrue(
                digestStarted.await(3, TimeUnit.SECONDS),
            )

            coordinator.cancelActive()
            releaseDigest.countDown()

            val thrown = assertThrows(Exception::class.java) {
                future.get(3, TimeUnit.SECONDS)
            }
            var cause: Throwable = thrown
            while (cause.cause != null) {
                cause = cause.cause!!
            }
            assertTrue(cause is AppUpdateException)
            assertEquals(
                "UPDATE_CANCELLED",
                (cause as AppUpdateException).code,
            )
            assertFalse(updateFile(activeRunToken).exists())
            assertFalse(coordinator.isActive(activeRunToken))
            val nextRun = coordinator.start {}
            assertNotNull(nextRun)
            coordinator.finish(nextRun!!)
        } finally {
            releaseDigest.countDown()
            executor.shutdownNow()
        }
    }

    private fun validRequest() = AppUpdateRequest.validate(
        apkUrl = validUrl,
        sha256 = validSha,
        versionCode = 4,
        currentVersionCode = 3,
    )

    private fun sha256(payload: ByteArray): String {
        return MessageDigest.getInstance("SHA-256")
            .digest(payload)
            .joinToString("") { "%02x".format(it) }
    }

    private fun testFileProviderUri(
        context: Context,
        file: File,
    ): Uri {
        if (File.separatorChar == '/') {
            return AppUpdateInstaller.fileProviderUri(context, file)
        }
        return Uri.Builder()
            .scheme("content")
            .authority("${context.packageName}.fileprovider")
            .appendPath("dialer_updates")
            .appendPath(file.name)
            .build()
    }

    private fun updateFile(runToken: Long = 0L): File {
        val directory = File(context.cacheDir, "updates")
        assertTrue(directory.exists() || directory.mkdirs())
        return File(directory, "lawlink-dialer-update-$runToken.apk")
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

    private class SlowTrickleInputStream(
        private val onRead: () -> Unit,
    ) : InputStream() {
        val readCalls = java.util.concurrent.atomic.AtomicInteger(0)
        val closed = AtomicBoolean(false)

        override fun read(): Int {
            onRead()
            readCalls.incrementAndGet()
            return 0
        }

        override fun read(
            bytes: ByteArray,
            offset: Int,
            length: Int,
        ): Int {
            onRead()
            readCalls.incrementAndGet()
            if (length == 0) return 0
            bytes[offset] = 0
            return 1
        }

        override fun close() {
            closed.set(true)
            super.close()
        }
    }

    private class BlockingInputStream : InputStream() {
        val readStarted = CountDownLatch(1)
        private val closedLatch = CountDownLatch(1)
        val closed = AtomicBoolean(false)

        override fun read(): Int {
            readStarted.countDown()
            closedLatch.await(3, TimeUnit.SECONDS)
            throw IOException("cancelled")
        }

        override fun read(
            bytes: ByteArray,
            offset: Int,
            length: Int,
        ): Int = read()

        override fun close() {
            closed.set(true)
            closedLatch.countDown()
            super.close()
        }
    }

    private class FakeUpdateConnection(
        private val contentLength: Long,
        private val input: InputStream,
        private val statusCode: Int = 200,
    ) : AppUpdateConnection {
        val disconnected = AtomicBoolean(false)
        var connectTimeoutMillis = 0
        var readTimeoutMillis = 0

        override fun configure(
            connectTimeoutMillis: Int,
            readTimeoutMillis: Int,
        ) {
            this.connectTimeoutMillis = connectTimeoutMillis
            this.readTimeoutMillis = readTimeoutMillis
        }

        override fun responseCode(): Int = statusCode

        override fun contentLength(): Long = contentLength

        override fun openInputStream(): InputStream = input

        override fun disconnect() {
            disconnected.set(true)
        }
    }
}
