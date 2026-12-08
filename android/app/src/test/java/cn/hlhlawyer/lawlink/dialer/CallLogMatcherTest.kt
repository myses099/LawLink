package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CallLogMatcherTest {
    private val dialedAt = 1_800_000_000_000L
    private val callEndedAt = dialedAt + 20_000L

    private fun record(
        number: String,
        timestampMillis: Long = dialedAt,
        durationSeconds: Long = 15,
        type: Int = CallLogMatcher.OUTGOING_CALL_TYPE,
        subscriptionId: Int? = 1,
    ) = RecordedCall(
        number = number,
        timestampMillis = timestampMillis,
        durationSeconds = durationSeconds,
        type = type,
        subscriptionId = subscriptionId,
    )

    @Test
    fun matchesOneOutgoingCallAndClassifiesConnected() {
        val match = CallLogMatcher.match(
            expectedNumber = "138 0000 0001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(record("+86 138 0000 0001")),
        )

        assertEquals("CONNECTED", match.technicalResult)
        assertEquals(15L, match.record?.durationSeconds)
    }

    @Test
    fun duplicateOutgoingRowsProduceUnknownInsteadOfGuessing() {
        val match = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(
                record("13800000001", subscriptionId = 1),
                record("13800000001", subscriptionId = 2),
            ),
        )

        assertEquals("UNKNOWN", match.technicalResult)
        assertNull(match.record)
        assertEquals("AMBIGUOUS_SUBSCRIPTION", match.reason)
    }

    @Test
    fun choosesClosestOutgoingRowWhenProviderReturnsDuplicatesForSameSim() {
        val match = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(
                record(
                    "13800000001",
                    timestampMillis = dialedAt - 2_000L,
                    durationSeconds = 15,
                    subscriptionId = 1,
                ),
                record(
                    "13800000001",
                    timestampMillis = dialedAt + 500L,
                    durationSeconds = 32,
                    subscriptionId = 1,
                ),
            ),
            expectedSubscriptionId = 1,
        )

        assertEquals("CONNECTED", match.technicalResult)
        assertEquals(32L, match.record?.durationSeconds)
        assertEquals("MATCHED", match.reason)
    }

    @Test
    fun ignoresCallsOutsideAttemptWindow() {
        val match = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(
                record(
                    "13800000001",
                    timestampMillis = dialedAt - 120_000L,
                ),
            ),
        )

        assertEquals("UNKNOWN", match.technicalResult)
        assertEquals("NO_OUTGOING_RECORD", match.reason)
    }

    @Test
    fun normalizesCountryCodeAndIgnoresDialExtension() {
        val match = CallLogMatcher.match(
            expectedNumber = "+86 138-0000-0001,123#",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(record("13800000001")),
        )

        assertEquals("CONNECTED", match.technicalResult)
        assertEquals(
            "13800000001",
            CallLogMatcher.normalizeNumber("0086 138-0000-0001;123"),
        )
    }

    @Test
    fun dualSimCanBeResolvedOnlyWhenSubscriptionIsKnown() {
        val rows = listOf(
            record("13800000001", durationSeconds = 15, subscriptionId = 1),
            record("13800000001", durationSeconds = 32, subscriptionId = 2),
        )

        val unknown = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = rows,
        )
        assertEquals("UNKNOWN", unknown.technicalResult)

        val selected = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = rows,
            expectedSubscriptionId = 2,
        )
        assertEquals("CONNECTED", selected.technicalResult)
        assertEquals(32L, selected.record?.durationSeconds)
    }

    @Test
    fun unspecifiedSubscriptionIsAcceptedOnlyWhenItIsTheSingleMatch() {
        val single = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(
                record("13800000001", subscriptionId = null),
            ),
            expectedSubscriptionId = 2,
        )
        assertEquals("CONNECTED", single.technicalResult)

        val ambiguous = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(
                record("13800000001", subscriptionId = null),
                record("13800000001", subscriptionId = null),
            ),
            expectedSubscriptionId = 2,
        )
        assertEquals("UNKNOWN", ambiguous.technicalResult)
    }

    @Test
    fun sqlNullAndInvalidSubscriptionBecomeUnknownInsteadOfZero() {
        assertEquals(
            null,
            CallLogMatcher.normalizeSubscriptionId(
                isNull = true,
                value = 0,
            ),
        )
        assertEquals(
            null,
            CallLogMatcher.normalizeSubscriptionId(
                isNull = false,
                value = -1,
            ),
        )
        assertEquals(
            2,
            CallLogMatcher.normalizeSubscriptionId(
                isNull = false,
                value = 2,
            ),
        )
    }

    @Test
    fun classifiesZeroAndShortCallsWithoutCallingThemConnected() {
        val noAnswer = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(record("13800000001", durationSeconds = 0)),
        )
        val shortCall = CallLogMatcher.match(
            expectedNumber = "13800000001",
            dialStartedAtMillis = dialedAt,
            callEndedAtMillis = callEndedAt,
            records = listOf(record("13800000001", durationSeconds = 9)),
        )

        assertEquals("NO_ANSWER", noAnswer.technicalResult)
        assertEquals("SHORT_CALL", shortCall.technicalResult)
    }

    @Test
    fun unknownResultIsNeverUpgradedWithoutCallLogEvidence() {
        val unknown = CallMatch("UNKNOWN")

        assertEquals(
            "UNKNOWN",
            CallLogMatcher.resolveTechnicalResult(
                match = unknown,
            ),
        )
        assertEquals(
            "CONNECTED",
            CallLogMatcher.resolveTechnicalResult(
                match = CallMatch("CONNECTED"),
            ),
        )
    }
}
