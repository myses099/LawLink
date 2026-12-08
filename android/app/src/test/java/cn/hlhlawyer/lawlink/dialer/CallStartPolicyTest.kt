package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Test

class CallStartPolicyTest {
    @Test
    fun `初始呼叫状态非空闲时立即线路忙失败`() {
        for (state in listOf(
            CallLineState.RINGING,
            CallLineState.OFFHOOK,
        )) {
            assertEquals(
                CallStartDecision.Failed(
                    failure = CallSetupFailure(
                        errorCode = "LINE_BUSY",
                        message = "线路正忙，已暂停防止连拨",
                    ),
                    durationSeconds = 0,
                ),
                CallStartPolicy.evaluateInitial(state),
            )
        }
    }

    @Test
    fun `初始呼叫状态 UNKNOWN 时失败关闭`() {
        assertEquals(
            CallStartDecision.Failed(
                failure = CallSetupFailure(
                    errorCode = "CALL_STATE_UNAVAILABLE",
                    message = "无法读取电话线路状态，已暂停自动外呼",
                ),
            ),
            CallStartPolicy.evaluateInitial(CallLineState.UNKNOWN),
        )
    }

    @Test
    fun `只有初始空闲后观察到 OFFHOOK 才认定本次外呼接管`() {
        assertEquals(
            CallStartDecision.Wait,
            CallStartPolicy.evaluateInitial(CallLineState.IDLE),
        )
        assertEquals(
            CallStartDecision.Active,
            CallStartPolicy.evaluateAfterLaunch(
                state = CallLineState.OFFHOOK,
                elapsedMillis = 500L,
            ),
        )
    }

    @Test
    fun `初始空闲后出现 RINGING 立即失败`() {
        assertEquals(
            CallStartDecision.Failed(
                failure = CallSetupFailure(
                    errorCode = "LINE_BUSY",
                    message = "线路正忙，已暂停防止连拨",
                ),
                durationSeconds = 0,
            ),
            CallStartPolicy.evaluateAfterLaunch(
                state = CallLineState.RINGING,
                elapsedMillis = 500L,
            ),
        )
    }

    @Test
    fun `十秒未观察到 OFFHOOK 时零时长失败并暂停防止连拨`() {
        assertEquals(
            CallStartDecision.Failed(
                failure = CallSetupFailure(
                    errorCode = "SYSTEM_DIALER_NOT_OPENED",
                    message = "未确认启动，已暂停防止连拨",
                ),
                durationSeconds = 0,
            ),
            CallStartPolicy.evaluateAfterLaunch(
                state = CallLineState.IDLE,
                elapsedMillis = CallStartPolicy.IDLE_TIMEOUT_MILLIS,
            ),
        )
    }

    @Test
    fun `等待系统电话时未到十秒仍保持等待`() {
        assertEquals(
            CallStartDecision.Wait,
            CallStartPolicy.evaluateAfterLaunch(
                state = CallLineState.IDLE,
                elapsedMillis =
                    CallStartPolicy.IDLE_TIMEOUT_MILLIS - 1,
            ),
        )
    }

    @Test
    fun `OFFHOOK 接管后即使超过十秒也不会再触发启动超时`() {
        assertEquals(
            CallStartDecision.Active,
            CallStartPolicy.evaluateAfterLaunch(
                state = CallLineState.OFFHOOK,
                elapsedMillis =
                    CallStartPolicy.IDLE_TIMEOUT_MILLIS * 3,
            ),
        )
    }

    @Test
    fun `派发后电话状态 UNKNOWN 时失败关闭`() {
        assertEquals(
            CallStartDecision.Failed(
                failure = CallSetupFailure(
                    errorCode = "CALL_STATE_UNAVAILABLE",
                    message = "无法读取电话线路状态，已暂停自动外呼",
                ),
            ),
            CallStartPolicy.evaluateAfterLaunch(
                state = CallLineState.UNKNOWN,
                elapsedMillis = 500L,
            ),
        )
    }

    @Test
    fun `挂断等待只有 IDLE 才允许结算`() {
        assertEquals(
            CallHangupDecision.Ended,
            CallStartPolicy.evaluateHangupWait(CallLineState.IDLE),
        )
        assertEquals(
            CallHangupDecision.Waiting,
            CallStartPolicy.evaluateHangupWait(CallLineState.OFFHOOK),
        )
        assertEquals(
            CallHangupDecision.Waiting,
            CallStartPolicy.evaluateHangupWait(CallLineState.RINGING),
        )
    }

    @Test
    fun `挂断等待读取 UNKNOWN 时不按 IDLE 结算`() {
        val decision = CallStartPolicy.evaluateHangupWait(
            CallLineState.UNKNOWN,
        )
        assertEquals(
            CallHangupDecision.Failed(
                CallSetupFailure(
                    errorCode = "CALL_STATE_UNAVAILABLE",
                    message = "无法读取电话线路状态，已暂停自动外呼",
                ),
            ),
            decision,
        )
    }
}
