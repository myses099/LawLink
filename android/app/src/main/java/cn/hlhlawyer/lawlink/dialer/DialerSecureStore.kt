package cn.hlhlawyer.lawlink.dialer

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.util.UUID

internal data class RawDialerCredentials(
    val serverUrl: String? = null,
    val deviceId: String? = null,
    val token: String? = null,
    val accountName: String? = null,
)

internal interface DialerSecureStoreBackend {
    fun read(): RawDialerCredentials
    fun write(credentials: DeviceCredentials): Boolean
    fun probe(): Boolean
    fun clear(): Boolean
    fun reset(): Boolean
}

internal enum class ClearIfTokenMatchesResult {
    CLEARED,
    ABSENT,
    TOKEN_MISMATCH,
}

internal class DialerSecureStoreException(
    val code: String,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

class DialerSecureStore internal constructor(
    private val backend: DialerSecureStoreBackend,
) {
    constructor(context: Context) : this(
        EncryptedDialerSecureStoreBackend(context.applicationContext),
    )

    fun save(credentials: DeviceCredentials) {
        locked {
            val normalized = credentials.copy(
                serverUrl = credentials.serverUrl.trimEnd('/'),
            )
            val firstError = runCatching {
                writeAndVerify(normalized)
            }.exceptionOrNull()
            if (firstError == null) return@locked

            if (!resetAndVerifyAbsent()) {
                throw unavailable(
                    "无法恢复设备凭证存储",
                    firstError,
                )
            }
            try {
                writeAndVerify(normalized)
            } catch (error: Exception) {
                throw unavailable(
                    "无法保存设备凭证",
                    error,
                )
            }
        }
    }

    fun load(): DeviceCredentials? {
        return locked {
            try {
                loadLocked()
            } catch (error: DialerSecureStoreException) {
                throw error
            } catch (error: Exception) {
                throw unavailable("无法读取设备凭证", error)
            }
        }
    }

    fun clear() {
        locked {
            clearLocked()
        }
    }

    fun preflight() {
        locked {
            try {
                loadLocked()
            } catch (error: DialerSecureStoreException) {
                throw error
            } catch (error: Exception) {
                throw unavailable("设备凭证预检读取失败", error)
            }
            val writable = runCatching {
                backend.probe()
            }.getOrDefault(false)
            if (!writable) {
                throw unavailable("设备凭证预检写入失败")
            }
        }
    }

    internal fun clearIfTokenMatches(
        expectedToken: String,
    ): ClearIfTokenMatchesResult {
        return locked {
            val current = try {
                loadLocked()
            } catch (error: DialerSecureStoreException) {
                throw error
            } catch (error: Exception) {
                throw unavailable("无法比较设备凭证", error)
            } ?: return@locked ClearIfTokenMatchesResult.ABSENT
            if (current.token != expectedToken) {
                return@locked ClearIfTokenMatchesResult.TOKEN_MISMATCH
            }
            clearLocked()
            ClearIfTokenMatchesResult.CLEARED
        }
    }

    private fun writeAndVerify(credentials: DeviceCredentials) {
        check(backend.write(credentials)) {
            "设备凭证写入 commit 失败"
        }
        val stored = loadLocked()
            ?: throw IllegalStateException("设备凭证写入后不可读")
        check(
            stored.serverUrl == credentials.serverUrl &&
                stored.deviceId == credentials.deviceId &&
                stored.token == credentials.token &&
                stored.accountName == credentials.accountName,
        ) {
            "设备凭证写入校验失败"
        }
    }

    private fun clearLocked() {
        val clearResult = runCatching {
            backend.clear()
        }
        val verifiedCleared =
            clearResult.getOrDefault(false) &&
                runCatching {
                    loadLocked() == null
                }.getOrDefault(false)
        if (verifiedCleared) {
            return
        }

        if (!resetAndVerifyAbsent()) {
            throw unavailable(
                "设备凭证清理 commit 失败",
                clearResult.exceptionOrNull(),
            )
        }
    }

    private fun resetAndVerifyAbsent(): Boolean {
        val reset = runCatching {
            backend.reset()
        }.getOrDefault(false)
        if (!reset) return false
        return runCatching {
            loadLocked() == null
        }.getOrDefault(false)
    }

    private fun loadLocked(): DeviceCredentials? {
        val raw = backend.read()
        if (
            raw.serverUrl == null &&
            raw.deviceId == null &&
            raw.token == null
        ) {
            return null
        }
        if (
            raw.serverUrl.isNullOrBlank() ||
            raw.deviceId.isNullOrBlank() ||
            raw.token.isNullOrBlank()
        ) {
            throw unavailable("设备凭证存储不完整")
        }
        return DeviceCredentials(
            serverUrl = raw.serverUrl,
            deviceId = raw.deviceId,
            token = raw.token,
            accountName = raw.accountName,
        )
    }

    private fun unavailable(
        message: String,
        cause: Throwable? = null,
    ): DialerSecureStoreException {
        return DialerSecureStoreException(
            code = DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
            message = message,
            cause = cause,
        )
    }

    private inline fun <T> locked(block: () -> T): T {
        return synchronized(STORE_LOCK, block)
    }

    companion object {
        private val STORE_LOCK = Any()
    }
}

@Suppress("DEPRECATION")
private class EncryptedDialerSecureStoreBackend(
    private val appContext: Context,
) : DialerSecureStoreBackend {
    private fun openPreferences(
        fileName: String = FILE_NAME,
    ): SharedPreferences {
        val masterKey = MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            appContext,
            fileName,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    override fun read(): RawDialerCredentials {
        val preferences = openPreferences()
        return RawDialerCredentials(
            serverUrl = preferences.getString(KEY_SERVER_URL, null),
            deviceId = preferences.getString(KEY_DEVICE_ID, null),
            token = preferences.getString(KEY_TOKEN, null),
            accountName = preferences.getString(KEY_ACCOUNT_NAME, null),
        )
    }

    override fun write(credentials: DeviceCredentials): Boolean {
        return openPreferences().edit()
            .putString(
                KEY_SERVER_URL,
                credentials.serverUrl.trimEnd('/'),
            )
            .putString(KEY_DEVICE_ID, credentials.deviceId)
            .putString(KEY_TOKEN, credentials.token)
            .putString(KEY_ACCOUNT_NAME, credentials.accountName)
            .commit()
    }

    override fun probe(): Boolean {
        val preferences = openPreferences(PROBE_FILE_NAME)
        val marker = UUID.randomUUID().toString()
        val written = preferences.edit()
            .putString(PROBE_KEY, marker)
            .commit()
        if (!written) return false
        val readable = preferences.getString(PROBE_KEY, null) == marker
        val removed = preferences.edit()
            .remove(PROBE_KEY)
            .commit()
        val verifiedRemoved = preferences.getString(PROBE_KEY, null) == null
        return readable && removed && verifiedRemoved
    }

    override fun clear(): Boolean {
        return openPreferences().edit().clear().commit()
    }

    override fun reset(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            return appContext.deleteSharedPreferences(FILE_NAME)
        }
        return appContext.getSharedPreferences(
            FILE_NAME,
            Context.MODE_PRIVATE,
        ).edit().clear().commit()
    }

    companion object {
        private const val FILE_NAME = "lawlink_dialer_secure"
        private const val PROBE_FILE_NAME =
            "lawlink_dialer_secure_probe"
        private const val PROBE_KEY = "probe"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_TOKEN = "token"
        private const val KEY_ACCOUNT_NAME = "account_name"
    }
}
