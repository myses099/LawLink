package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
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
}
