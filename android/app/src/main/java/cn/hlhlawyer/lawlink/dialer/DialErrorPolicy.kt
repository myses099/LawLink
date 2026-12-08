package cn.hlhlawyer.lawlink.dialer

internal enum class DialerAuthFailureAction {
    NONE,
    INVALID_DEVICE,
    AUTH_CONFIGURATION_ERROR,
}

object DialErrorPolicy {
    const val AUTH_CONFIGURATION_ERROR = "AUTH_CONFIGURATION_ERROR"
    const val LOCAL_STATE_UNAVAILABLE = "LOCAL_STATE_UNAVAILABLE"
    const val REVOKE_LOCAL_STATE_UNAVAILABLE =
        "REVOKE_LOCAL_STATE_UNAVAILABLE"
    const val REVOKE_SERVICE_STOP_TIMEOUT =
        "REVOKE_SERVICE_STOP_TIMEOUT"
    const val PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED =
        "PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED"

    internal fun authenticationFailureAction(
        error: DialerApiException,
    ): DialerAuthFailureAction {
        return when {
            error.errorCode == "INVALID_DEVICE" ->
                DialerAuthFailureAction.INVALID_DEVICE
            error.statusCode == 401 || error.statusCode == 403 ->
                DialerAuthFailureAction.AUTH_CONFIGURATION_ERROR
            else -> DialerAuthFailureAction.NONE
        }
    }

    internal fun normalizedAuthenticationError(
        error: DialerApiException,
    ): DialerApiException {
        if (
            authenticationFailureAction(error) !=
            DialerAuthFailureAction.AUTH_CONFIGURATION_ERROR
        ) {
            return error
        }
        return DialerApiException(
            message = "服务端认证配置异常，设备凭证已保留",
            statusCode = error.statusCode,
            errorCode = AUTH_CONFIGURATION_ERROR,
            retryable = false,
            retryAfterMillis = error.retryAfterMillis,
        )
    }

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
