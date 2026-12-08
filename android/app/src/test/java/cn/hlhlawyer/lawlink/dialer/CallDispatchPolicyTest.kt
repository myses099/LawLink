package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CallDispatchPolicyTest {
    private val phone = "13800000001"
    private val hmacKey = "test-only-hmac-key".toByteArray()

    private class MemoryBackend : CallDispatchMarkerBackend {
        var record: StoredCallDispatchMarker? = null

        override fun read(): StoredCallDispatchMarker? = record

        override fun write(marker: StoredCallDispatchMarker): Boolean {
            record = marker
            return true
        }

        override fun clear(): Boolean {
            record = null
            return true
        }
    }

    private fun store(
        backend: MemoryBackend = MemoryBackend(),
        clock: () -> Long = { 1_000L },
    ) = CallDispatchMarkerStore(
        backend = backend,
        phoneHasher = CallDispatchPhoneHasher(hmacKey),
        nowMillis = clock,
    )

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
    fun `两阶段 marker 只保存指令号码 HMAC 和状态`() {
        val backend = MemoryBackend()
        val store = store(backend)

        val dispatching = store.begin("command-1", phone)
        assertNotNull(dispatching)
        assertEquals(CallDispatchStage.DISPATCHING, dispatching?.stage)
        assertEquals(
            CallDispatchStage.DISPATCHING,
            backend.record?.stage,
        )
        assertFalse(backend.record.toString().contains(phone))

        val dispatched = store.markDispatched(dispatching!!)
        assertNotNull(dispatched)
        assertEquals(CallDispatchStage.DISPATCHED, dispatched?.stage)
        assertEquals(
            CallDispatchStage.DISPATCHED,
            backend.record?.stage,
        )
        assertFalse(backend.record.toString().contains(phone))
    }

    @Test
    fun `DISPATCHING 重启判为不确定而 DISPATCHED 可恢复监控`() {
        val store = store()
        val dispatching = store.begin("command-1", phone)!!
        val dispatched = store.markDispatched(dispatching)!!

        assertEquals(
            CallDispatchRecoveryDecision.UNCERTAIN,
            store.restartDecision(
                marker = dispatching,
                commandId = "command-1",
                phone = phone,
            ),
        )
        assertEquals(
            CallDispatchRecoveryDecision.RESUME,
            store.restartDecision(
                marker = dispatched,
                commandId = "command-1",
                phone = phone,
            ),
        )
        assertEquals(
            CallDispatchRecoveryDecision.IGNORE,
            store.restartDecision(
                marker = dispatched,
                commandId = "command-2",
                phone = phone,
            ),
        )
    }

    @Test
    fun `旧版明文 marker 只迁移为不确定信号`() {
        val store = store()
        val legacy = CallDispatchMarker(
            commandId = "command-1",
            numberHmac =
                CallDispatchMarkerPolicy.LEGACY_UNCERTAIN_HMAC,
            stage = CallDispatchStage.DISPATCHED,
            createdAtMillis = 1_000L,
        )

        assertEquals(
            CallDispatchRecoveryDecision.UNCERTAIN,
            store.restartDecision(
                marker = legacy,
                commandId = "command-1",
                phone = phone,
            ),
        )
    }

    @Test
    fun `marker 到期后读取即清理`() {
        var now = 1_000L
        val backend = MemoryBackend()
        val store = store(backend) { now }

        store.begin("command-1", phone)
        now += CallDispatchMarkerPolicy.TTL_MILLIS + 1L

        assertNull(store.load())
        assertNull(backend.record)
    }

    @Test
    fun `DISPATCHING 和 DISPATCHED 都可作为接管候选`() {
        val store = store()
        val dispatching = store.begin("command-1", phone)!!
        val dispatched = store.markDispatched(dispatching)!!

        assertTrue(
            store.isTakeoverCandidate(
                marker = dispatching,
                commandId = "command-1",
                phone = phone,
            ),
        )
        assertTrue(
            store.isTakeoverCandidate(
                marker = dispatched,
                commandId = "command-1",
                phone = phone,
            ),
        )
        assertFalse(
            store.isTakeoverCandidate(
                marker = dispatched,
                commandId = "command-1",
                phone = "13800000002",
            ),
        )
    }

    @Test
    fun `OFFHOOK 时必须二次读取 marker 再判断线路忙`() {
        assertTrue(
            CallDispatchWaitPolicy.shouldRecheckMarker(
                CallLineState.OFFHOOK,
            ),
        )
        assertFalse(
            CallDispatchWaitPolicy.shouldRecheckMarker(
                CallLineState.IDLE,
            ),
        )
    }

    @Test
    fun `恢复监控按派发时刻而不是重新等待时刻计算十秒`() {
        val marker = CallDispatchMarker(
            commandId = "command-1",
            numberHmac = "hmac",
            stage = CallDispatchStage.DISPATCHED,
            createdAtMillis = 10_000L,
        )

        assertEquals(
            12_000L,
            CallDispatchWaitPolicy.elapsedMillisForDecision(
                marker = marker,
                nowMillis = 22_000L,
                waitStartedAtElapsedMillis = 100_000L,
                nowElapsedMillis = 101_000L,
            ),
        )
        assertEquals(
            1_000L,
            CallDispatchWaitPolicy.elapsedMillisForDecision(
                marker = null,
                nowMillis = 22_000L,
                waitStartedAtElapsedMillis = 100_000L,
                nowElapsedMillis = 101_000L,
            ),
        )
    }

    @Test
    fun `号码 HMAC 稳定且不包含明文`() {
        val hasher = CallDispatchPhoneHasher(hmacKey)
        val first = hasher.hash(phone)
        val second = hasher.hash("+86 138 0000 0001")

        assertEquals(first, second)
        assertFalse(first.contains(phone))
        assertTrue(hasher.matches(first, phone))
        assertFalse(
            hasher.matches(first, "13800000002"),
        )
    }

    @Test
    fun `CallLog 有匹配记录时为已拨证据`() {
        val result = CallLogReadResult.Success(
            listOf(
                RecordedCall(
                    number = "+86 138 0000 0001",
                    type = CallLogMatcher.OUTGOING_CALL_TYPE,
                    timestampMillis = 1_000L,
                    durationSeconds = 5L,
                    subscriptionId = 1,
                ),
            ),
        )

        assertEquals(
            CallDispatchIdleEvidence.RECORDED,
            CallDispatchEvidencePolicy.evaluate(
                result = result,
                expectedNumber = phone,
            ),
        )
    }

    @Test
    fun `CallLog 无匹配记录时不能认定已经拨出`() {
        assertEquals(
            CallDispatchIdleEvidence.NO_RECORD,
            CallDispatchEvidencePolicy.evaluate(
                result = CallLogReadResult.Success(emptyList()),
                expectedNumber = phone,
            ),
        )
    }

    @Test
    fun `CallLog 读取失败时返回状态不可用`() {
        assertEquals(
            CallDispatchIdleEvidence.UNAVAILABLE,
            CallDispatchEvidencePolicy.evaluate(
                result = CallLogReadResult.Failure("query failed"),
                expectedNumber = phone,
            ),
        )
    }
}
