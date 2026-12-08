package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertThrows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DialerApiTest {
    companion object {
        private const val FINGERPRINT_HASH =
            "2dd51c29a6d006de16016c4c4c464d787bdf12995636e61d9d54f514efc17cf7"
    }

    @Test
    fun `只接受不含敏感组件的 HTTPS 服务地址`() {
        DialerApi("https://crm.example.com")
        DialerApi("https://crm.example.com/lawlink")

        for (invalid in listOf(
            "http://crm.example.com",
            "https://user:pass@crm.example.com",
            "https://crm.example.com/?token=secret",
            "https://crm.example.com/#fragment",
            "https://crm.example.com/../admin",
        )) {
            assertThrows(IllegalArgumentException::class.java) {
                DialerApi(invalid)
            }
        }
    }

    @Test
    fun `空响应和畸形命令按协议错误失败关闭`() {
        assertNull(parseDialCommandResponse("null"))
        for (invalid in listOf(
            "",
            "{}",
            """{"command":[]}""",
            """{"command":{"id":"c1","phone":"13800000001","status":"UNKNOWN"}}""",
        )) {
            assertThrows(DialerApiException::class.java) {
                parseDialCommandResponse(invalid)
            }
        }
    }

    @Test
    fun `解析服务端有效拨号指令`() {
        val command = parseDialCommandResponse(
            """
            {
              "command": {
                "id": "c1",
                "clientName": "客户",
                "phone": "13800000001",
                "phoneLast4": "0001",
                "status": "DIALING",
                "expiresAt": "2026-12-07T03:00:30.000Z",
                "dialingAt": "2026-12-07T03:00:00.000Z"
              }
            }
            """.trimIndent(),
        )

        assertEquals("c1", command?.id)
        assertEquals("DIALING", command?.status)
        assertEquals("13800000001", command?.phone)
    }

    @Test
    fun `配对请求体必须包含小写六十四位设备指纹`() {
        val body = buildPairRequestBody(
            code = "ABCD2345",
            deviceName = "销售手机",
            appVersion = "1.3",
            fingerprintHash = FINGERPRINT_HASH,
        )

        assertEquals(
            FINGERPRINT_HASH,
            body.getString("fingerprintHash"),
        )
        assertTrue(
            body.getString("fingerprintHash")
                .matches(Regex("^[0-9a-f]{64}$")),
        )
    }

    @Test
    fun `非法设备指纹在发送请求前失败关闭`() {
        assertThrows(DialerApiException::class.java) {
            buildPairRequestBody(
                code = "ABCD2345",
                deviceName = "销售手机",
                appVersion = "1.3",
                fingerprintHash = "A".repeat(64),
            )
        }
    }

    @Test
    fun `服务端错误响应保留 errorCode 和 retryable`() {
        val error = parseDialerApiResponseError(
            statusCode = 503,
            payload = """
                {
                  "error": "SERVICE_BUSY",
                  "message": "外呼服务繁忙，请稍后重试",
                  "retryable": true
                }
            """.trimIndent(),
            retryAfterMillis = 1_000,
        )

        assertEquals(503, error.statusCode)
        assertEquals("SERVICE_BUSY", error.errorCode)
        assertEquals("外呼服务繁忙，请稍后重试", error.message)
        assertTrue(error.retryable)
        assertEquals(1_000L, error.retryAfterMillis)
    }
}
