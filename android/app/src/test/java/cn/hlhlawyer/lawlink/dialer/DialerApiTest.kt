package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertThrows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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

    @Test
    fun `设备撤销请求使用 bearer 和新空 JSON 接口`() {
        val credentials = DeviceCredentials(
            serverUrl = "https://crm.example.com",
            deviceId = "device-a",
            token = "device-secret-token",
        )

        val request = buildRevokeRequestSpec(credentials)

        assertEquals("POST", request.method)
        assertEquals("/api/dialer/device/revoke", request.path)
        assertEquals(
            "Bearer device-secret-token",
            request.authorizationHeader,
        )
        assertEquals("{}", request.body)
        assertFalse(request.path.contains(credentials.deviceId))
    }

    @Test
    fun `解绑成功时先撤销服务器再清理本地并停止服务`() {
        val calls = mutableListOf<String>()

        val failure = revokeThenClearPairing(
            credentials = DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "device-secret-token",
            ),
            revoke = { calls += "revoke" },
            clearLocal = { calls += "clear" },
            stopService = { calls += "stop" },
        )

        assertNull(failure)
        assertEquals(
            listOf("revoke", "clear", "stop"),
            calls,
        )
    }

    @Test
    fun `解绑网络失败和五百错误保留本地凭证并返回可重试`() {
        for (error in listOf(
            DialerApiException(
                message = "无法连接外呼服务",
                retryable = true,
            ),
            DialerApiException(
                message = "外呼服务暂时不可用",
                statusCode = 500,
                errorCode = "INTERNAL_ERROR",
            ),
        )) {
            val calls = mutableListOf<String>()
            val failure = revokeThenClearPairing(
                credentials = DeviceCredentials(
                    "https://crm.example.com",
                    "device-a",
                    "device-secret-token",
                ),
                revoke = {
                    calls += "revoke"
                    throw error
                },
                clearLocal = { calls += "clear" },
                stopService = { calls += "stop" },
            )

            assertNotNull(failure)
            assertTrue(failure!!.retryable)
            assertEquals(listOf("revoke"), calls)
        }
    }

    @Test
    fun `服务端明确 INVALID_DEVICE 时允许清理本地并停止服务`() {
        val calls = mutableListOf<String>()
        val failure = revokeThenClearPairing(
            credentials = DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "device-secret-token",
            ),
            revoke = {
                calls += "revoke"
                throw DialerApiException(
                    message = "设备凭证无效或已撤销",
                    statusCode = 401,
                    errorCode = "INVALID_DEVICE",
                )
            },
            clearLocal = { calls += "clear" },
            stopService = { calls += "stop" },
        )

        assertNull(failure)
        assertEquals(
            listOf("revoke", "clear", "stop"),
            calls,
        )
    }
}
