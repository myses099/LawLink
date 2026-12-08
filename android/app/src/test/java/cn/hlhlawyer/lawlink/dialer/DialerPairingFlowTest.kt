package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DialerPairingFlowTest {
    companion object {
        private const val FINGERPRINT_HASH =
            "2dd51c29a6d006de16016c4c4c464d787bdf12995636e61d9d54f514efc17cf7"
    }

    @Test
    fun `原生指纹生成失败时受控拒绝且不发送配对请求`() {
        var requestSent = false

        val error = assertThrows(DeviceIdentityException::class.java) {
            pairWithDeviceIdentity(
                fingerprintProvider = {
                    throw DeviceIdentityException(
                        DeviceIdentityException.DEVICE_FINGERPRINT_UNAVAILABLE,
                        "无法读取设备指纹",
                    )
                },
                pairRequest = {
                    requestSent = true
                    PairResult(
                        DeviceCredentials(
                            "https://crm.example.com",
                            "device-a",
                            "token",
                        ),
                        "销售手机",
                    )
                },
            )
        }

        assertEquals(
            "DEVICE_FINGERPRINT_UNAVAILABLE",
            error.code,
        )
        assertFalse(requestSent)
    }

    @Test
    fun `配对请求接收原生层生成的指纹`() {
        var submittedFingerprint = ""
        val result = pairWithDeviceIdentity(
            fingerprintProvider = { FINGERPRINT_HASH },
            pairRequest = { fingerprintHash ->
                submittedFingerprint = fingerprintHash
                PairResult(
                    DeviceCredentials(
                        "https://crm.example.com",
                        "device-a",
                        "token",
                    ),
                    "销售手机",
                )
            },
        )

        assertEquals(FINGERPRINT_HASH, submittedFingerprint)
        assertEquals("device-a", result.credentials.deviceId)
    }

    @Test
    fun `设备绑定业务错误完整传递到 JS 数据`() {
        for (code in listOf(
            "DEVICE_BOUND_TO_ANOTHER_USER",
            "DEVICE_ALREADY_BOUND",
            "USER_ALREADY_HAS_DEVICE",
        )) {
            val failure = pairingFailureFrom(
                DialerApiException(
                    message = "服务端业务拒绝",
                    statusCode = 409,
                    errorCode = code,
                ),
            )
            val data = pairingFailureData(failure)

            assertEquals(code, failure.errorCode)
            assertEquals("服务端业务拒绝", failure.message)
            assertFalse(failure.retryable)
            assertEquals(code, data.getString("errorCode"))
            assertEquals("服务端业务拒绝", data.getString("message"))
            assertFalse(data.getBoolean("retryable"))
            assertEquals(409, data.getInt("statusCode"))
        }
    }

    @Test
    fun `SERVICE_BUSY 保留可重试标记`() {
        val failure = pairingFailureFrom(
            DialerApiException(
                message = "外呼服务繁忙，请稍后重试",
                statusCode = 503,
                errorCode = "SERVICE_BUSY",
                retryable = true,
                retryAfterMillis = 1_000,
            ),
        )
        val data = pairingFailureData(failure)

        assertEquals("SERVICE_BUSY", failure.errorCode)
        assertTrue(failure.retryable)
        assertEquals("SERVICE_BUSY", data.getString("errorCode"))
        assertTrue(data.getBoolean("retryable"))
        assertEquals(1_000L, data.getLong("retryAfterMillis"))
    }

    @Test
    fun `会话操作保留服务端错误码重试标记和状态码`() {
        for ((code, status, retryable) in listOf(
            Triple("DEVICE_OFFLINE", 409, true),
            Triple("SESSION_CONFLICT", 409, true),
            Triple("FORBIDDEN", 403, false),
        )) {
            val failure = sessionFailureFrom(
                DialerApiException(
                    message = "服务端会话拒绝",
                    statusCode = status,
                    errorCode = code,
                    retryable = retryable,
                    retryAfterMillis = 2_000,
                ),
                fallbackCode = "SESSION_CONTROL_FAILED",
                fallbackMessage = "外呼会话操作失败",
            )
            val data = sessionFailureData(failure)

            assertEquals(code, failure.errorCode)
            assertEquals("服务端会话拒绝", failure.message)
            assertEquals(status, failure.statusCode)
            assertEquals(retryable, failure.retryable)
            assertEquals(code, data.getString("errorCode"))
            assertEquals(status, data.getInt("statusCode"))
            assertEquals(retryable, data.getBoolean("retryable"))
            assertEquals(2_000L, data.getLong("retryAfterMillis"))
        }
    }

    @Test
    fun `会话网络失败使用稳定兜底码并保留可重试`() {
        val failure = sessionFailureFrom(
            DialerApiException(
                message = "无法连接外呼服务",
                retryable = true,
            ),
            fallbackCode = "SESSION_STATUS_FAILED",
            fallbackMessage = "读取外呼会话失败",
        )

        assertEquals("SESSION_STATUS_FAILED", failure.errorCode)
        assertEquals("无法连接外呼服务", failure.message)
        assertTrue(failure.retryable)
    }

    @Test
    fun `会话状态插件数据保留 deviceOnline`() {
        val payload = dialSessionStatusData(
            DialSessionStatus(
                session = DialSessionSummary(
                    status = "PAUSED",
                    pauseReason = "MANUAL_PAUSE",
                    currentCommandId = null,
                ),
                deviceOnline = false,
            ),
        )

        assertFalse(payload.getBoolean("deviceOnline"))
        assertEquals(
            "PAUSED",
            payload.getJSONObject("session").getString("status"),
        )
    }

    @Test
    fun `普通网络错误仍使用稳定的 PAIR_FAILED`() {
        val failure = pairingFailureFrom(
            DialerApiException(
                message = "无法连接外呼服务",
                retryable = true,
            ),
        )

        assertEquals("PAIR_FAILED", failure.errorCode)
        assertEquals("无法连接外呼服务", failure.message)
        assertTrue(failure.retryable)
    }

    @Test
    fun `设备名包含厂商型号和 Android 系统版本`() {
        assertEquals(
            "Xiaomi 2211133C · Android 14",
            formatDialerDeviceName(
                manufacturer = "Xiaomi",
                model = "2211133C",
                androidRelease = "14",
            ),
        )
        assertEquals(
            "Android 15",
            formatDialerDeviceName(
                manufacturer = " ",
                model = "",
                androidRelease = "15",
            ),
        )
    }
}
