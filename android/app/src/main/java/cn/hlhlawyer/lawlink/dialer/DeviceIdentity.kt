package cn.hlhlawyer.lawlink.dialer

import android.content.Context
import android.provider.Settings
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Locale

class DeviceIdentityException(
    val code: String,
    message: String,
) : IllegalStateException(message) {
    companion object {
        const val DEVICE_FINGERPRINT_UNAVAILABLE =
            "DEVICE_FINGERPRINT_UNAVAILABLE"
    }
}

object DeviceIdentity {
    private const val DOMAIN_SEPARATED_PREFIX =
        "lawlink:crm-dialer:device:v1:"
    private const val HEX = "0123456789abcdef"

    internal fun hash(packageName: String, androidId: String): String {
        val normalizedAndroidId = androidId.trim().lowercase(Locale.ROOT)
        if (packageName.isBlank() || normalizedAndroidId.isBlank()) {
            throw unavailable()
        }
        val input = DOMAIN_SEPARATED_PREFIX +
            packageName +
            ":" +
            normalizedAndroidId
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(input.toByteArray(StandardCharsets.UTF_8))
        val encoded = CharArray(digest.size * 2)
        digest.forEachIndexed { index, byte ->
            val value = byte.toInt() and 0xff
            encoded[index * 2] = HEX[value ushr 4]
            encoded[index * 2 + 1] = HEX[value and 0x0f]
        }
        return String(encoded)
    }

    internal fun fingerprint(
        packageName: String,
        androidIdProvider: () -> String?,
    ): String {
        if (packageName.isBlank()) {
            throw unavailable()
        }
        val androidId = try {
            androidIdProvider()
        } catch (_: Exception) {
            throw unavailable()
        }
        if (androidId.isNullOrBlank()) {
            throw unavailable()
        }
        return try {
            hash(packageName, androidId)
        } catch (_: Exception) {
            throw unavailable()
        }
    }

    fun fingerprint(context: Context): String =
        fingerprint(context.packageName) {
            Settings.Secure.getString(
                context.contentResolver,
                Settings.Secure.ANDROID_ID,
            )
        }

    private fun unavailable() = DeviceIdentityException(
        DeviceIdentityException.DEVICE_FINGERPRINT_UNAVAILABLE,
        "无法读取设备指纹",
    )
}
