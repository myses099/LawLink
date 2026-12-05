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
    fun `重启恢复保留服务端 dialingAt 以前的时长`() {
        val processNowElapsed = 50_000L
        val wallNow = 1_800_000_120_000L
        val dialingAt = 1_800_000_100_000L

        assertEquals(
            30_000L,
            CallTiming.restoredElapsedBaseline(
                nowElapsedMillis = processNowElapsed,
                nowWallMillis = wallNow,
                dialingAtMillis = dialingAt,
            ),
        )
    }

    @Test
    fun `设备时钟回拨不会产生负数时长`() {
        assertEquals(
            0L,
            CallTiming.elapsedMillis(2_000L, 1_000L),
        )
    }
}
