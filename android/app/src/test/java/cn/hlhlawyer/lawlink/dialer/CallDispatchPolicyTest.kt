package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CallDispatchPolicyTest {
    @Test
    fun `Activity 派发前只允许 IDLE`() {
        assertNull(
            CallDispatchFencePolicy.evaluate(CallLineState.IDLE),
        )
        assertEquals(
            "LINE_BUSY",
            CallDispatchFencePolicy.evaluate(
                CallLineState.RINGING,
            )?.errorCode,
        )
        assertEquals(
            "LINE_BUSY",
            CallDispatchFencePolicy.evaluate(
                CallLineState.OFFHOOK,
            )?.errorCode,
        )
        assertEquals(
            "CALL_STATE_UNAVAILABLE",
            CallDispatchFencePolicy.evaluate(
                CallLineState.UNKNOWN,
            )?.errorCode,
        )
    }

    @Test
    fun `持久 marker 只恢复对应服务器指令`() {
        val marker = CallDispatchMarker(
            commandId = "command-1",
            dispatchedAtMillis = 1_000L,
            phone = "13800000001",
        )

        assertTrue(
            CallDispatchMarkerPolicy.canRecover(
                marker = marker,
                serverCommandId = "command-1",
            ),
        )
        assertFalse(
            CallDispatchMarkerPolicy.canRecover(
                marker = marker,
                serverCommandId = "command-2",
            ),
        )
        assertFalse(
            CallDispatchMarkerPolicy.canRecover(
                marker = null,
                serverCommandId = "command-1",
            ),
        )
    }

    @Test
    fun `派发 marker 必须同时匹配指令和号码`() {
        val marker = CallDispatchMarker(
            commandId = "command-1",
            dispatchedAtMillis = 1_000L,
            phone = "13800000001",
        )

        assertTrue(
            CallDispatchMarkerPolicy.matches(
                marker = marker,
                commandId = "command-1",
                phone = "13800000001",
            ),
        )
        assertFalse(
            CallDispatchMarkerPolicy.matches(
                marker = marker,
                commandId = "command-2",
                phone = "13800000001",
            ),
        )
        assertFalse(
            CallDispatchMarkerPolicy.matches(
                marker = marker,
                commandId = "command-1",
                phone = "13800000002",
            ),
        )
    }
}
