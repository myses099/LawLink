package cn.hlhlawyer.lawlink.dialer

object DialErrorPolicy {
    fun isRetryable(error: DialerApiException): Boolean {
        val status = error.statusCode
        return error.retryable ||
            (
                status != null &&
                    (
                        status == 408 ||
                            status == 429 ||
                            status >= 500
                        )
                )
    }

    fun retryDelayMillis(
        error: DialerApiException,
        fallbackMillis: Long,
    ): Long {
        return error.retryAfterMillis
            ?.coerceIn(1_000L, 60_000L)
            ?: fallbackMillis
    }
}
