package cn.hlhlawyer.lawlink.dialer

data class RecordedCall(
    val number: String,
    val timestampMillis: Long,
    val durationSeconds: Long,
    val type: Int,
    val subscriptionId: Int? = null,
)

data class CallMatch(
    val technicalResult: String,
    val record: RecordedCall? = null,
)

object CallLogMatcher {
    const val OUTGOING_CALL_TYPE = 2
    private const val START_TOLERANCE_MILLIS = 3_000L
    private const val END_TOLERANCE_MILLIS = 5_000L

    fun normalizeNumber(raw: String): String {
        val withoutExtension = raw
            .substringBefore(',')
            .substringBefore(';')
            .substringBefore('#')
        var digits = withoutExtension.filter(Char::isDigit)
        if (digits.startsWith("0086") && digits.length > 11) {
            digits = digits.removePrefix("0086")
        } else if (digits.startsWith("86") && digits.length == 13) {
            digits = digits.removePrefix("86")
        }
        return digits
    }

    fun classifyDuration(durationSeconds: Long): String {
        return when {
            durationSeconds <= 0L -> "NO_ANSWER"
            durationSeconds < 10L -> "SHORT_CALL"
            else -> "CONNECTED"
        }
    }

    fun normalizeSubscriptionId(
        isNull: Boolean,
        value: Int,
    ): Int? {
        return if (
            isNull ||
            value == android.telephony.SubscriptionManager
                .INVALID_SUBSCRIPTION_ID
        ) {
            null
        } else {
            value
        }
    }

    fun match(
        expectedNumber: String,
        dialStartedAtMillis: Long,
        callEndedAtMillis: Long,
        records: List<RecordedCall>,
        expectedSubscriptionId: Int? = null,
    ): CallMatch {
        val normalizedExpected = normalizeNumber(expectedNumber)
        if (normalizedExpected.length < 6) {
            return CallMatch("UNKNOWN")
        }
        val windowStart = dialStartedAtMillis - START_TOLERANCE_MILLIS
        val windowEnd = callEndedAtMillis + END_TOLERANCE_MILLIS
        val numberMatches = records.filter { record ->
            record.type == OUTGOING_CALL_TYPE &&
                record.timestampMillis in windowStart..windowEnd &&
                normalizeNumber(record.number) == normalizedExpected
        }
        val matches = numberMatches.filter { record ->
            expectedSubscriptionId == null ||
                record.subscriptionId == null ||
                record.subscriptionId == expectedSubscriptionId
        }
        val knownSubscriptionMatches =
            if (expectedSubscriptionId == null) {
                emptyList()
            } else {
                matches.filter {
                    it.subscriptionId == expectedSubscriptionId
                }
            }
        val candidates = if (knownSubscriptionMatches.isNotEmpty()) {
            knownSubscriptionMatches
        } else {
            matches
        }
        if (candidates.size != 1) {
            return CallMatch("UNKNOWN")
        }
        val record = candidates.single()
        return CallMatch(
            technicalResult = classifyDuration(record.durationSeconds),
            record = record,
        )
    }

    fun resolveTechnicalResult(match: CallMatch): String {
        return match.technicalResult
    }
}
