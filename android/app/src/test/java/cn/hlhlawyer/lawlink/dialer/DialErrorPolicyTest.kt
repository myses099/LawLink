package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DialErrorPolicyTest {
    @Test
    fun `永久客户端错误不再无限重试`() {
        for (status in listOf(400, 404, 409, 410)) {
            assertFalse(
                DialErrorPolicy.isRetryable(
                    DialerApiException(
                        message = "永久错误",
                        statusCode = status,
                    ),
                ),
            )
        }
    }

    @Test
    fun `网络错误与服务器繁忙允许重试`() {
        assertTrue(
            DialErrorPolicy.isRetryable(
                DialerApiException(
                    message = "网络中断",
                    retryable = true,
                ),
            ),
        )
        assertTrue(
            DialErrorPolicy.isRetryable(
                DialerApiException(
                    message = "服务繁忙",
                    statusCode = 503,
                    retryable = true,
                ),
            ),
        )
    }

    @Test
    fun `协议错误没有网络状态时失败关闭`() {
        assertFalse(
            DialErrorPolicy.isRetryable(
                DialerApiException(
                    message = "拨号指令格式无效",
                ),
            ),
        )
    }

    @Test
    fun `服务端 Retry-After 覆盖本地退避时间`() {
        assertEquals(
            5_000L,
            DialErrorPolicy.retryDelayMillis(
                DialerApiException(
                    message = "限流",
                    statusCode = 429,
                    retryable = true,
                    retryAfterMillis = 5_000L,
                ),
                fallbackMillis = 2_000L,
            ),
        )
    }

    @Test
    fun `只有显式 INVALID_DEVICE 才判定设备失效`() {
        assertEquals(
            DialerAuthFailureAction.INVALID_DEVICE,
            DialErrorPolicy.authenticationFailureAction(
                DialerApiException(
                    message = "设备已撤销",
                    statusCode = 401,
                    errorCode = "INVALID_DEVICE",
                ),
            ),
        )
        assertEquals(
            DialerAuthFailureAction.AUTH_CONFIGURATION_ERROR,
            DialErrorPolicy.authenticationFailureAction(
                DialerApiException(
                    message = "未授权",
                    statusCode = 401,
                ),
            ),
        )
        assertEquals(
            DialerAuthFailureAction.AUTH_CONFIGURATION_ERROR,
            DialErrorPolicy.authenticationFailureAction(
                DialerApiException(
                    message = "禁止访问",
                    statusCode = 403,
                ),
            ),
        )
    }

    @Test
    fun `裸 401 和 403 归一为稳定的认证配置错误`() {
        for (status in listOf(401, 403)) {
            val normalized = DialErrorPolicy.normalizedAuthenticationError(
                DialerApiException(
                    message = "服务端认证配置异常",
                    statusCode = status,
                    errorCode = "UNAUTHORIZED",
                ),
            )

            assertEquals(
                DialErrorPolicy.AUTH_CONFIGURATION_ERROR,
                normalized.errorCode,
            )
            assertEquals(status, normalized.statusCode)
            assertFalse(normalized.retryable)
        }
    }
}
