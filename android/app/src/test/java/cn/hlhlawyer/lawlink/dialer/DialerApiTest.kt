package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertThrows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DialerApiTest {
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
}
