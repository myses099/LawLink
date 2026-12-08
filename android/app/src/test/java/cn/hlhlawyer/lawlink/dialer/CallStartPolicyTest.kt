package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Test

class CallStartPolicyTest {
    @Test
    fun `十秒后系统电话仍空闲时提交零时长明确失败`() {
        val decision = CallStartPolicy.evaluate(
            isIdle = true,
            elapsedMillis = CallStartPolicy.IDLE_TIMEOUT_MILLIS,
        )

        assertEquals(
            CallStartDecision.Timeout(
                technicalResult = "FAILED",
                failureCode = "SYSTEM_DIALER_NOT_OPENED",
                durationSeconds = 0,
                message =
                    "系统电话未打开，请开启小米“后台弹出界面”权限",
            ),
            decision,
        )
    }

    @Test
    fun `十秒内仍空闲时继续等待系统电话`() {
        assertEquals(
            CallStartDecision.Wait,
            CallStartPolicy.evaluate(
                isIdle = true,
                elapsedMillis =
                    CallStartPolicy.IDLE_TIMEOUT_MILLIS - 1,
            ),
        )
    }

    @Test
    fun `任意非空闲状态都取消失败路径`() {
        assertEquals(
            CallStartDecision.Active,
            CallStartPolicy.evaluate(
                isIdle = false,
                elapsedMillis = 0L,
            ),
        )
        assertEquals(
            CallStartDecision.Active,
            CallStartPolicy.evaluate(
                isIdle = false,
                elapsedMillis =
                    CallStartPolicy.IDLE_TIMEOUT_MILLIS * 3,
            ),
        )
    }
}
