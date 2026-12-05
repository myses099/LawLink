package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallMonitorPolicyTest {
    @Test
    fun `基础模式仍等待通话结束但不猜测六十秒接通`() {
        assertTrue(CallMonitorPolicy.shouldWaitForIdle(true))
        assertFalse(CallMonitorPolicy.shouldWaitForIdle(false))
        assertFalse(
            CallMonitorPolicy.shouldReportProgress(
                callLogGranted = false,
                alreadyReported = false,
                elapsedSeconds = 120,
                thresholdSeconds = 60,
            ),
        )
    }

    @Test
    fun `精确模式六十秒进度只上报一次`() {
        assertFalse(
            CallMonitorPolicy.shouldReportProgress(
                callLogGranted = true,
                alreadyReported = false,
                elapsedSeconds = 59,
                thresholdSeconds = 60,
            ),
        )
        assertTrue(
            CallMonitorPolicy.shouldReportProgress(
                callLogGranted = true,
                alreadyReported = false,
                elapsedSeconds = 60,
                thresholdSeconds = 60,
            ),
        )
        assertFalse(
            CallMonitorPolicy.shouldReportProgress(
                callLogGranted = true,
                alreadyReported = true,
                elapsedSeconds = 90,
                thresholdSeconds = 60,
            ),
        )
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
