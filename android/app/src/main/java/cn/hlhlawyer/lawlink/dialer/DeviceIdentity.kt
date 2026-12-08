package cn.hlhlawyer.lawlink.dialer

import android.content.Context
import android.provider.Settings
import java.nio.charset.StandardCharsets
import java.security.MessageDigest

class DeviceIdentityException(
    val code: String,
    message: String,
) : IllegalStateException(message) {
    companion object {
        const val ANDROID_ID_UNAVAILABLE = "ANDROID_ID_UNAVAILABLE"
    }
}

object DeviceIdentity {
    private const val DOMAIN_SEPARATED_PREFIX =
        "lawlink:crm-dialer:device:v1:"
    private const val HEX = "0123456789abcdef"

    fun hash(androidId: String): String {
        if (androidId.isBlank()) {
            throw DeviceIdentityException(
                DeviceIdentityException.ANDROID_ID_UNAVAILABLE,
                "无法读取 Android 设备标识",
            )
        }
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(
                (DOMAIN_SEPARATED_PREFIX + androidId)
                    .toByteArray(StandardCharsets.UTF_8),
            )
        val encoded = CharArray(digest.size * 2)
        digest.forEachIndexed { index, byte ->
            val value = byte.toInt() and 0xff
            encoded[index * 2] = HEX[value ushr 4]
            encoded[index * 2 + 1] = HEX[value and 0x0f]
        }
        return String(encoded)
    }

    private fun readAndroidId(context: Context): String {
        val androidId = Settings.Secure.getString(
            context.contentResolver,
            Settings.Secure.ANDROID_ID,
        )
        if (androidId.isNullOrBlank()) {
            throw DeviceIdentityException(
                DeviceIdentityException.ANDROID_ID_UNAVAILABLE,
                "无法读取 Android 设备标识",
            )
        }
        return androidId
    }

    fun fingerprint(context: Context): String =
        hash(readAndroidId(context))
}
