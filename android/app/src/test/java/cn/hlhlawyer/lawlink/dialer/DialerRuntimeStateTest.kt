package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Test

class DialerRuntimeStateTest {
    @Test
    fun `手机界面可读取当前客户和通话结果`() {
        val command = DialCommand(
            id = "command-a",
            clientName = "测试客户",
            phone = "13800000001",
            phoneLast4 = "0001",
            legalRepresentative = "张三",
            status = "PENDING",
            expiresAt = "2026-12-08T09:00:30.000Z",
            dialingAt = null,
        )

        DialerRuntimeState.begin(command)
        assertEquals(
            "张三",
            DialerRuntimeState.snapshot().legalRepresentative,
        )
        DialerRuntimeState.update(
            commandId = command.id,
            phase = "DIALING",
            message = "正在拨号",
            startedAtMillis = 1_800_000_000_000L,
        )
        assertEquals(
            "张三",
            DialerRuntimeState.snapshot().legalRepresentative,
        )
        DialerRuntimeState.update(
            commandId = command.id,
            phase = "CALL_ENDED",
            message = "通话已结束",
            endedAtMillis = 1_800_000_020_000L,
        )
        assertEquals(
            "张三",
            DialerRuntimeState.snapshot().legalRepresentative,
        )
        DialerRuntimeState.completed(
            commandId = command.id,
            technicalResult = "CONNECTED",
            message = "已接通",
            endedAtMillis = 1_800_000_020_000L,
        )

        val snapshot = DialerRuntimeState.snapshot()
        assertEquals("测试客户", snapshot.clientName)
        assertEquals("0001", snapshot.phoneLast4)
        assertEquals("张三", snapshot.legalRepresentative)
        assertEquals("COMPLETED", snapshot.phase)
        assertEquals("CONNECTED", snapshot.technicalResult)
        assertEquals(1_800_000_020_000L, snapshot.endedAtMillis)
    }
}
