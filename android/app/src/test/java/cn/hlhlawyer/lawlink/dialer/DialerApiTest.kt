package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertThrows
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
}
