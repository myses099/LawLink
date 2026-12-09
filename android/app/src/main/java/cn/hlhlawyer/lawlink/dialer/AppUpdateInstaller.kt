package cn.hlhlawyer.lawlink.dialer

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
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
private const val APP_UPDATE_FILE_NAME = "lawlink-dialer-latest.apk"
private const val APP_UPDATE_DIRECTORY = "updates"
private const val APP_UPDATE_PROVIDER_ROOT = "dialer_updates"
private const val APP_UPDATE_MIME =
    "application/vnd.android.package-archive"
private const val MAX_APK_BYTES = 256L * 1024L * 1024L
private const val DOWNLOAD_BUFFER_BYTES = 32 * 1024
private val APP_UPDATE_SHA256 = Regex("^[0-9a-f]{64}$")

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
    val file: File,
    val contentUri: Uri,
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

internal class AppUpdateInstaller(
    private val context: Context,
) {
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

    fun downloadAndVerify(
        request: AppUpdateRequest,
        onProgress: (AppUpdateProgress) -> Unit = {},
    ): PreparedAppUpdate {
        val directory = updateDirectory(context)
        val destination = File(directory, APP_UPDATE_FILE_NAME)
        destination.delete()

        val connection = try {
            URL(request.uri.toString()).openConnection()
                as HttpURLConnection
        } catch (error: Exception) {
            throw AppUpdateException(
                "UPDATE_DOWNLOAD_FAILED",
                "无法连接更新下载服务",
                retryable = true,
            )
        }

        try {
            connection.requestMethod = "GET"
            connection.connectTimeout = 15_000
            connection.readTimeout = 30_000
            connection.instanceFollowRedirects = false
            connection.setRequestProperty(
                "Accept",
                APP_UPDATE_MIME,
            )
            connection.setRequestProperty(
                "Accept-Encoding",
                "identity",
            )
            if (connection.responseCode != HttpURLConnection.HTTP_OK) {
                throw AppUpdateException(
                    "UPDATE_DOWNLOAD_FAILED",
                    "更新下载服务暂不可用",
                    retryable = true,
                )
            }
            val contentLength = connection.contentLength.toLong()
            if (contentLength <= 0L) {
                throw AppUpdateException(
                    "UPDATE_LENGTH_MISSING",
                    "更新包缺少 Content-Length",
                    retryable = true,
                )
            }
            if (contentLength > MAX_APK_BYTES) {
                throw AppUpdateException(
                    "UPDATE_TOO_LARGE",
                    "更新包超过允许大小",
                )
            }

            onProgress(AppUpdateProgress("DOWNLOADING", 0))
            var lastPercent = -1
            connection.inputStream.use { input ->
                writeDownloadToFile(
                    input = input,
                    declaredLength = contentLength,
                    destination = destination,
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
            onProgress(AppUpdateProgress("VERIFYING"))
            verifyDownloadedFile(
                file = destination,
                expectedSha256 = request.sha256,
                expectedLength = contentLength,
            )
            return PreparedAppUpdate(
                file = destination,
                contentUri = fileProviderUri(context, destination),
            )
        } catch (error: AppUpdateException) {
            destination.delete()
            throw error
        } catch (error: Exception) {
            destination.delete()
            throw AppUpdateException(
                "UPDATE_DOWNLOAD_FAILED",
                "更新包下载失败",
                retryable = true,
            )
        } finally {
            connection.disconnect()
        }
    }

    fun launchInstaller(
        prepared: PreparedAppUpdate,
    ): AppUpdateLaunchResult {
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
                canonical.name != APP_UPDATE_FILE_NAME
            ) {
                throw AppUpdateException(
                    "INVALID_UPDATE_PATH",
                    "拒绝缓存目录之外的文件",
                )
            }
            return Uri.Builder()
                .scheme("content")
                .authority("${context.packageName}.fileprovider")
                .appendPath(APP_UPDATE_PROVIDER_ROOT)
                .appendPath(canonical.name)
                .build()
        }

        fun writeDownloadToFile(
            input: InputStream,
            declaredLength: Long,
            destination: File,
            onProgress: ((Long, Long) -> Unit)? = null,
        ): Long {
            if (
                declaredLength <= 0L ||
                declaredLength > MAX_APK_BYTES
            ) {
                destination.delete()
                throw AppUpdateException(
                    "UPDATE_LENGTH_MISMATCH",
                    "更新包长度无效",
                )
            }
            destination.parentFile?.mkdirs()
            var copied = 0L
            try {
                FileOutputStream(destination).use { output ->
                    val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        copied += read
                        if (copied > declaredLength) {
                            throw AppUpdateException(
                                "UPDATE_LENGTH_MISMATCH",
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
                        "UPDATE_LENGTH_MISMATCH",
                        "更新包实际长度与 Content-Length 不一致",
                    )
                }
                return copied
            } catch (error: Exception) {
                destination.delete()
                if (error is AppUpdateException) throw error
                throw AppUpdateException(
                    "UPDATE_DOWNLOAD_FAILED",
                    "写入更新包失败",
                    retryable = true,
                )
            }
        }

        fun verifyDownloadedFile(
            file: File,
            expectedSha256: String,
            expectedLength: Long? = null,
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
                    "UPDATE_LENGTH_MISMATCH",
                    "更新包长度校验失败",
                )
            }
            val actualSha256 = sha256(file)
            if (
                !MessageDigest.isEqual(
                    actualSha256.toByteArray(Charsets.US_ASCII),
                    expectedSha256.toByteArray(Charsets.US_ASCII),
                )
            ) {
                file.delete()
                throw AppUpdateException(
                    "UPDATE_HASH_MISMATCH",
                    "更新包完整性校验失败",
                )
            }
        }

        private fun sha256(file: File): String {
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
    }
}
