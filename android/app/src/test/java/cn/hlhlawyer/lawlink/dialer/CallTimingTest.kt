package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Test

class CallTimingTest {
    @Test
    fun `挂断时间固定后 CallLog 查询延迟不计入通话时长`() {
        val startedAt = 1_800_000_000_000L
        val endedAt = startedAt + 60_500L

        assertEquals(60L, CallTiming.elapsedSeconds(startedAt, endedAt))
    }

    @Test
    fun `设备时钟回拨不会产生负数时长`() {
        assertEquals(
            0L,
            CallTiming.elapsedMillis(2_000L, 1_000L),
        )
    }
}
