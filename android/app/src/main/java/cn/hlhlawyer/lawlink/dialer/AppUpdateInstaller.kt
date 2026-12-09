package cn.hlhlawyer.lawlink.dialer

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.Locale

internal const val APP_UPDATE_APK_URL =
    "https://lawlink.hlhlawyer.cn/downloads/" +
        "lawlink-dialer-latest.apk"
private const val APP_UPDATE_FILE_PREFIX = "lawlink-dialer-update-"
private const val APP_UPDATE_DIRECTORY = "updates"
private const val APP_UPDATE_MIME =
    "application/vnd.android.package-archive"
private const val MAX_APK_BYTES = 256L * 1024L * 1024L
private const val DOWNLOAD_BUFFER_BYTES = 32 * 1024
private const val CONNECT_TIMEOUT_MILLIS = 15_000
private const val READ_TIMEOUT_MILLIS = 30_000
private const val UPDATE_TOTAL_TIMEOUT_MILLIS = 5L * 60L * 1_000L
private val APP_UPDATE_SHA256 = Regex("^[0-9a-f]{64}$")
private val APP_UPDATE_CACHE_NAME =
    Regex("^lawlink-dialer-update-\\d+\\.apk$")

internal data class AppUpdateRequest(
    val uri: URI,
    val sha256: String,
    val versionCode: Int,
) {
    companion object {
        fun fromPayload(
            payload: JSONObject?,
            currentVersionCode: Int,
        ): AppUpdateRequest {
            return validate(
                apkUrl = payload?.optString("apkUrl").orEmpty(),
                sha256 = payload?.optString("sha256").orEmpty(),
                versionCode = payload?.optInt("versionCode", 0) ?: 0,
                currentVersionCode = currentVersionCode,
            )
        }

        fun validate(
            apkUrl: String?,
            sha256: String?,
            versionCode: Int,
            currentVersionCode: Int,
        ): AppUpdateRequest {
            val uri = runCatching { URI(apkUrl.orEmpty()) }
                .getOrElse {
                    throw AppUpdateException(
                        "INVALID_UPDATE_URL",
                        "更新地址格式错误",
                    )
                }
            if (
                apkUrl != APP_UPDATE_APK_URL ||
                uri.toString() != APP_UPDATE_APK_URL ||
                uri.scheme != "https" ||
                uri.host != "lawlink.hlhlawyer.cn" ||
                uri.port != -1 ||
                uri.userInfo != null ||
                uri.query != null ||
                uri.fragment != null
            ) {
                throw AppUpdateException(
                    "INVALID_UPDATE_URL",
                    "更新地址不是批准的正式站地址",
                )
            }
            if (
                sha256 == null ||
                !APP_UPDATE_SHA256.matches(sha256)
            ) {
                throw AppUpdateException(
                    "INVALID_UPDATE_SHA256",
                    "更新包 SHA256 格式错误",
                )
            }
            if (
                versionCode <= 0 ||
                versionCode <= currentVersionCode
            ) {
                throw AppUpdateException(
                    "UPDATE_NOT_NEWER",
                    "没有可安装的更高版本",
                )
            }
            return AppUpdateRequest(
                uri = uri,
                sha256 = sha256,
                versionCode = versionCode,
            )
        }
    }
}

internal enum class UpdateInstallGate {
    LAUNCH_INSTALLER,
    OPEN_UNKNOWN_SOURCES_SETTINGS,
}

internal data class AppUpdateProgress(
    val phase: String,
    val percent: Int? = null,
)

internal data class PreparedAppUpdate(
    val runToken: Long,
    val file: File,
    val contentUri: Uri,
    val verifiedLength: Long,
    val verifiedSha256: String,
)

internal data class AppUpdateLaunchResult(
    val installerOpened: Boolean,
    val openedSettings: Boolean,
    val userConfirmationRequired: Boolean,
)

internal class AppUpdateException(
    val code: String,
    override val message: String,
    val retryable: Boolean = false,
) : Exception(message)

internal interface AppUpdateConnection {
    fun configure(
        connectTimeoutMillis: Int,
        readTimeoutMillis: Int,
    )

    fun responseCode(): Int

    fun contentLength(): Long

    fun openInputStream(): InputStream

    fun disconnect()
}

private class HttpAppUpdateConnection(
    uri: URI,
) : AppUpdateConnection {
    private val connection =
        URL(uri.toString()).openConnection() as HttpURLConnection

    override fun configure(
        connectTimeoutMillis: Int,
        readTimeoutMillis: Int,
    ) {
        connection.requestMethod = "GET"
        connection.connectTimeout = connectTimeoutMillis
        connection.readTimeout = readTimeoutMillis
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Accept", APP_UPDATE_MIME)
        connection.setRequestProperty("Accept-Encoding", "identity")
    }

    override fun responseCode(): Int = connection.responseCode

    override fun contentLength(): Long =
        connection.contentLength.toLong()

    override fun openInputStream(): InputStream =
        connection.inputStream

    override fun disconnect() {
        connection.disconnect()
    }
}

internal class AppUpdateInstallCoordinator {
    private val lock = Any()
    private var nextRunToken = 0L
    private var runningRunToken: Long? = null
    private var cancelAction: ((Long) -> Unit)? = null

    fun start(action: (Long) -> Unit): Long? {
        synchronized(lock) {
            if (runningRunToken != null) return null
            val runToken = ++nextRunToken
            runningRunToken = runToken
            cancelAction = action
            return runToken
        }
    }

    fun finish(runToken: Long): Boolean {
        synchronized(lock) {
            if (runningRunToken != runToken) return false
            cancelAction = null
            runningRunToken = null
            return true
        }
    }

    fun cancelActive(): Long? {
        val cancelled = synchronized(lock) {
            val runToken = runningRunToken
            val current = cancelAction
            cancelAction = null
            runningRunToken = null
            runToken to current
        }
        val runToken = cancelled.first
        val action = cancelled.second
        if (runToken != null) {
            runCatching { action?.invoke(runToken) }
        }
        return runToken
    }

    fun isActive(runToken: Long): Boolean {
        return synchronized(lock) {
            runningRunToken == runToken
        }
    }

    fun claimLaunch(
        runToken: Long,
        validate: () -> Boolean,
    ): Boolean {
        return synchronized(lock) {
            runningRunToken == runToken && validate()
        }
    }

    val isRunning: Boolean
        get() = synchronized(lock) { runningRunToken != null }
}

internal class AppUpdateInstaller(
    private val context: Context,
    private val connectionFactory: (URI) -> AppUpdateConnection = {
        HttpAppUpdateConnection(it)
    },
    private val fileProviderUriFactory: (Context, File) -> Uri =
        ::defaultFileProviderUri,
    private val sha256Provider: (File) -> String =
        ::defaultFileSha256,
    private val elapsedRealtime: () -> Long = {
        SystemClock.elapsedRealtime()
    },
    private val totalTimeoutMillis: Long =
        UPDATE_TOTAL_TIMEOUT_MILLIS,
) {
    @Volatile
    private var cancelled = false

    @Volatile
    private var activeConnection: AppUpdateConnection? = null

    @Volatile
    private var activeInputStream: InputStream? = null

    @Volatile
    private var activeDestination: File? = null

    @Volatile
    private var activeRunToken: Long? = null

    fun requiresUnknownSourcesPermission(): Boolean {
        val canInstall =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
                context.packageManager.canRequestPackageInstalls()
        return resolveInstallGate(canInstall) ==
            UpdateInstallGate.OPEN_UNKNOWN_SOURCES_SETTINGS
    }

    fun openUnknownSourcesSettings(): AppUpdateLaunchResult {
        val intent = unknownSourcesSettingsIntent(context)
        startActivity(intent)
        return AppUpdateLaunchResult(
            installerOpened = false,
            openedSettings = true,
            userConfirmationRequired = true,
        )
    }

    fun cancelActiveDownload() {
        cancelled = true
        runCatching { activeInputStream?.close() }
        runCatching { activeConnection?.disconnect() }
        activeDestination?.delete()
    }

    fun cancelRun(runToken: Long) {
        if (activeRunToken == runToken) {
            cancelActiveDownload()
        }
        runCatching {
            File(
                updateDirectory(context),
                updateFileName(runToken),
            ).delete()
        }
    }

    fun cleanupTemporaryFile() {
        runCatching {
            updateDirectory(context)
                .listFiles()
                .orEmpty()
                .filter { APP_UPDATE_CACHE_NAME.matches(it.name) }
                .forEach(File::delete)
        }
    }

    fun downloadAndVerify(
        request: AppUpdateRequest,
        runToken: Long = 0L,
        onProgress: (AppUpdateProgress) -> Unit = {},
    ): PreparedAppUpdate {
        val directory = updateDirectory(context)
        val destination = File(directory, updateFileName(runToken))
        destination.delete()
        cancelled = false
        activeRunToken = runToken
        activeDestination = destination
        val startedAtMillis = elapsedRealtime()
        var connection: AppUpdateConnection? = null
        var input: InputStream? = null
        var completed = false

        fun checkTransport() {
            if (cancelled) {
                throw AppUpdateException(
                    "UPDATE_CANCELLED",
                    "更新下载已取消",
                    retryable = true,
                )
            }
            if (
                elapsedRealtime() - startedAtMillis >=
                totalTimeoutMillis
            ) {
                throw AppUpdateException(
                    "UPDATE_TOTAL_TIMEOUT",
                    "更新下载超过总时限",
                    retryable = true,
                )
            }
        }

        try {
            checkTransport()
            connection = connectionFactory(request.uri)
            activeConnection = connection
            connection.configure(
                connectTimeoutMillis = CONNECT_TIMEOUT_MILLIS,
                readTimeoutMillis = READ_TIMEOUT_MILLIS,
            )
            checkTransport()
            if (
                connection.responseCode() !=
                HttpURLConnection.HTTP_OK
            ) {
                throw AppUpdateException(
                    "UPDATE_HTTP",
                    "更新下载服务暂不可用",
                    retryable = true,
                )
            }
            checkTransport()
            val contentLength = connection.contentLength()
            if (contentLength <= 0L) {
                throw AppUpdateException(
                    "UPDATE_APK_LENGTH",
                    "更新包 Content-Length 无效",
                    retryable = true,
                )
            }
            if (contentLength > MAX_APK_BYTES) {
                throw AppUpdateException(
                    "UPDATE_APK_LENGTH",
                    "更新包超过允许大小",
                )
            }

            onProgress(AppUpdateProgress("DOWNLOADING", 0))
            var lastPercent = -1
            input = connection.openInputStream()
            activeInputStream = input
            input.use { stream ->
                writeDownloadToFile(
                    input = stream,
                    declaredLength = contentLength,
                    destination = destination,
                    checkTransport = ::checkTransport,
                    onProgress = { copied, total ->
                        val percent = (
                            (copied * 100L) / total
                            ).toInt()
                        if (percent != lastPercent) {
                            lastPercent = percent
                            onProgress(
                                AppUpdateProgress(
                                    "DOWNLOADING",
                                    percent,
                                ),
                            )
                        }
                    },
                )
            }
            input = null
            activeInputStream = null
            checkTransport()
            onProgress(AppUpdateProgress("VERIFYING"))
            verifyDownloadedFile(
                file = destination,
                expectedSha256 = request.sha256,
                expectedLength = contentLength,
                hasher = sha256Provider,
            )
            checkTransport()
            val prepared = PreparedAppUpdate(
                runToken = runToken,
                file = destination,
                contentUri = fileProviderUriFactory(
                    context,
                    destination,
                ),
                verifiedLength = contentLength,
                verifiedSha256 = request.sha256,
            )
            completed = true
            return prepared
        } catch (error: Exception) {
            if (cancelled) {
                throw AppUpdateException(
                    "UPDATE_CANCELLED",
                    "更新下载已取消",
                    retryable = true,
                )
            }
            if (error is AppUpdateException) throw error
            throw AppUpdateException(
                "UPDATE_NETWORK",
                "更新包下载失败",
                retryable = true,
            )
        } finally {
            runCatching { input?.close() }
            activeInputStream = null
            activeConnection = null
            runCatching { connection?.disconnect() }
            activeDestination = null
            activeRunToken = null
            if (!completed) destination.delete()
        }
    }

    fun isPreparedMetadataCurrent(
        prepared: PreparedAppUpdate,
    ): Boolean {
        return runCatching {
            val expectedFile = File(
                updateDirectory(context),
                updateFileName(prepared.runToken),
            ).canonicalFile
            val actualFile = prepared.file.canonicalFile
            actualFile == expectedFile &&
                actualFile.isFile &&
                actualFile.length() == prepared.verifiedLength &&
                APP_UPDATE_SHA256.matches(
                    prepared.verifiedSha256,
                )
        }.getOrDefault(false)
    }

    fun discardPrepared(prepared: PreparedAppUpdate) {
        prepared.file.delete()
    }

    fun launchInstaller(
        prepared: PreparedAppUpdate,
        isRunActive: () -> Boolean = { true },
    ): AppUpdateLaunchResult {
        if (!isRunActive() || cancelled) {
            discardPrepared(prepared)
            throw AppUpdateException(
                "UPDATE_CANCELLED",
                "更新任务已取消",
                retryable = true,
            )
        }
        if (!isPreparedMetadataCurrent(prepared)) {
            discardPrepared(prepared)
            throw AppUpdateException(
                "UPDATE_FILE_MISSING",
                "更新包不存在或元数据已变化",
            )
        }
        if (!isRunActive() || cancelled) {
            discardPrepared(prepared)
            throw AppUpdateException(
                "UPDATE_CANCELLED",
                "更新任务已取消",
                retryable = true,
            )
        }
        if (requiresUnknownSourcesPermission()) {
            return openUnknownSourcesSettings()
        }
        val intent = installIntent(prepared.contentUri)
        startActivity(intent)
        return AppUpdateLaunchResult(
            installerOpened = true,
            openedSettings = false,
            userConfirmationRequired = true,
        )
    }

    private fun startActivity(intent: Intent) {
        val launchIntent =
            if (context is Activity) {
                intent
            } else {
                Intent(intent).addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK,
                )
            }
        context.startActivity(launchIntent)
    }

    companion object {
        fun resolveInstallGate(
            canInstallPackages: Boolean,
        ): UpdateInstallGate {
            return if (canInstallPackages) {
                UpdateInstallGate.LAUNCH_INSTALLER
            } else {
                UpdateInstallGate.OPEN_UNKNOWN_SOURCES_SETTINGS
            }
        }

        fun unknownSourcesSettingsIntent(context: Context): Intent {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${context.packageName}"),
                )
            } else {
                Intent(Settings.ACTION_SECURITY_SETTINGS)
            }
        }

        fun installIntent(contentUri: Uri): Intent {
            val intent = Intent(Intent.ACTION_VIEW)
                .setDataAndType(contentUri, APP_UPDATE_MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            intent.clipData =
                ClipData.newRawUri("LawLink 外呼更新", contentUri)
            return intent
        }

        fun fileProviderUri(
            context: Context,
            file: File,
        ): Uri {
            val updateDirectory = updateDirectory(context)
            val canonical = file.canonicalFile
            if (
                canonical.parentFile != updateDirectory ||
                !APP_UPDATE_CACHE_NAME.matches(canonical.name)
            ) {
                throw AppUpdateException(
                    "INVALID_UPDATE_PATH",
                    "拒绝缓存目录之外的文件",
                )
            }
            return FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                canonical,
            )
        }

        fun writeDownloadToFile(
            input: InputStream,
            declaredLength: Long,
            destination: File,
            checkTransport: (() -> Unit)? = null,
            onProgress: ((Long, Long) -> Unit)? = null,
        ): Long {
            if (
                declaredLength <= 0L ||
                declaredLength > MAX_APK_BYTES
            ) {
                destination.delete()
                throw AppUpdateException(
                    "UPDATE_APK_LENGTH",
                    "更新包长度无效",
                )
            }
            destination.parentFile?.mkdirs()
            var copied = 0L
            try {
                FileOutputStream(destination).use { output ->
                    val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
                    while (true) {
                        checkTransport?.invoke()
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        checkTransport?.invoke()
                        copied += read
                        if (copied > declaredLength) {
                            throw AppUpdateException(
                                "UPDATE_APK_LENGTH",
                                "更新包实际长度超过声明值",
                            )
                        }
                        output.write(buffer, 0, read)
                        onProgress?.invoke(copied, declaredLength)
                    }
                    output.fd.sync()
                }
                if (copied != declaredLength) {
                    throw AppUpdateException(
                        "UPDATE_APK_LENGTH",
                        "更新包实际长度与 Content-Length 不一致",
                    )
                }
                return copied
            } catch (error: Exception) {
                destination.delete()
                try {
                    checkTransport?.invoke()
                } catch (transportError: AppUpdateException) {
                    throw transportError
                }
                if (error is AppUpdateException) throw error
                throw AppUpdateException(
                    "UPDATE_NETWORK",
                    "写入更新包失败",
                    retryable = true,
                )
            }
        }

        fun verifyDownloadedFile(
            file: File,
            expectedSha256: String,
            expectedLength: Long? = null,
            hasher: (File) -> String = ::defaultFileSha256,
        ) {
            if (!file.isFile) {
                throw AppUpdateException(
                    "UPDATE_FILE_MISSING",
                    "更新包不存在",
                )
            }
            if (
                expectedLength != null &&
                file.length() != expectedLength
            ) {
                file.delete()
                throw AppUpdateException(
                    "UPDATE_APK_LENGTH",
                    "更新包长度校验失败",
                )
            }
            val actualSha256 = hasher(file)
            if (
                !MessageDigest.isEqual(
                    actualSha256.toByteArray(Charsets.US_ASCII),
                    expectedSha256.toByteArray(Charsets.US_ASCII),
                )
            ) {
                file.delete()
                throw AppUpdateException(
                    "UPDATE_HASH",
                    "更新包完整性校验失败",
                )
            }
        }

        private fun updateDirectory(context: Context): File {
            val cache = context.cacheDir.canonicalFile
            val directory = File(cache, APP_UPDATE_DIRECTORY)
                .canonicalFile
            if (
                directory.parentFile != cache ||
                directory.name != APP_UPDATE_DIRECTORY
            ) {
                throw AppUpdateException(
                    "INVALID_UPDATE_PATH",
                    "更新缓存目录不合法",
                )
            }
            if (!directory.exists() && !directory.mkdirs()) {
                throw AppUpdateException(
                    "UPDATE_CACHE_UNAVAILABLE",
                    "无法创建更新缓存目录",
                )
            }
            return directory
        }

        private fun updateFileName(runToken: Long): String {
            return "$APP_UPDATE_FILE_PREFIX$runToken.apk"
        }
    }
}

private fun defaultFileProviderUri(
    context: Context,
    file: File,
): Uri {
    return AppUpdateInstaller.fileProviderUri(context, file)
}

private fun defaultFileSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
        val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (read > 0) digest.update(buffer, 0, read)
        }
    }
    return digest.digest().joinToString("") {
        String.format(Locale.US, "%02x", it.toInt() and 0xff)
    }
}
