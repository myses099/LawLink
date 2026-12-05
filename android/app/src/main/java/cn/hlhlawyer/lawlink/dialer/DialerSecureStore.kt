package cn.hlhlawyer.lawlink.dialer

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

@Suppress("DEPRECATION")
class DialerSecureStore(context: Context) {
    private val appContext = context.applicationContext

    private fun openPreferences(): SharedPreferences {
        val masterKey = MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            appContext,
            FILE_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    @Synchronized
    fun save(credentials: DeviceCredentials) {
        try {
            writeCredentials(credentials, openPreferences())
        } catch (_: Exception) {
            resetLocalPreferences()
            writeCredentials(credentials, openPreferences())
        }
    }

    @Synchronized
    fun load(): DeviceCredentials? {
        return try {
            val preferences = openPreferences()
            val serverUrl = preferences.getString(KEY_SERVER_URL, null)
            val deviceId = preferences.getString(KEY_DEVICE_ID, null)
            val token = preferences.getString(KEY_TOKEN, null)
            if (
                serverUrl.isNullOrBlank() ||
                deviceId.isNullOrBlank() ||
                token.isNullOrBlank()
            ) {
                null
            } else {
                DeviceCredentials(serverUrl, deviceId, token)
            }
        } catch (_: Exception) {
            null
        }
    }

    @Synchronized
    fun clear() {
        try {
            openPreferences().edit().clear().commit()
        } catch (_: Exception) {
            resetLocalPreferences()
        }
    }

    private fun writeCredentials(
        credentials: DeviceCredentials,
        preferences: SharedPreferences,
    ) {
        val saved = preferences.edit()
            .putString(
                KEY_SERVER_URL,
                credentials.serverUrl.trimEnd('/'),
            )
            .putString(KEY_DEVICE_ID, credentials.deviceId)
            .putString(KEY_TOKEN, credentials.token)
            .commit()
        check(saved) { "无法保存设备凭证" }
    }

    private fun resetLocalPreferences() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            appContext.deleteSharedPreferences(FILE_NAME)
        } else {
            runCatching {
                appContext.getSharedPreferences(
                    FILE_NAME,
                    Context.MODE_PRIVATE,
                ).edit().clear().commit()
            }
        }
    }

    companion object {
        private const val FILE_NAME = "lawlink_dialer_secure"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_TOKEN = "token"
    }
}
