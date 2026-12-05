package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallMonitorPolicyTest {
    @Test
    fun `只等待通话回到空闲，不根据振铃猜测接通`() {
        assertTrue(CallMonitorPolicy.shouldWaitForIdle(true))
        assertFalse(CallMonitorPolicy.shouldWaitForIdle(false))
    }

    @Test
    fun `仅结束事件允许把已落库的409视为幂等`() {
        val conflict = DialerApiException(
            message = "指令状态不允许此操作",
            statusCode = 409,
            errorCode = "ILLEGAL_COMMAND_TRANSITION",
        )

        assertTrue(
            CallMonitorPolicy.isIdempotentProgressConflict(
                "CALL_ENDED",
                conflict,
            ),
        )
        assertFalse(
            CallMonitorPolicy.isIdempotentProgressConflict(
                "DIALING",
                conflict,
            ),
        )
        assertFalse(
            CallMonitorPolicy.isIdempotentProgressConflict(
                "CALL_ENDED",
                DialerApiException(
                    message = "服务繁忙",
                    statusCode = 503,
                    errorCode = "SERVICE_BUSY",
                ),
            ),
        )
    }
}
