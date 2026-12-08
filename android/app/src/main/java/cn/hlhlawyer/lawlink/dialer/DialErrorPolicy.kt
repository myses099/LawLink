package cn.hlhlawyer.lawlink.dialer

internal enum class DialerAuthFailureAction {
    NONE,
    INVALID_DEVICE,
    AUTH_CONFIGURATION_ERROR,
}

object DialErrorPolicy {
    const val AUTH_CONFIGURATION_ERROR = "AUTH_CONFIGURATION_ERROR"
    const val DEVICE_REVOKE_PENDING = "DEVICE_REVOKE_PENDING"
    const val LOCAL_STATE_UNAVAILABLE = "LOCAL_STATE_UNAVAILABLE"
    const val PAIRING_LOCAL_STORAGE_FAILED =
        "PAIRING_LOCAL_STORAGE_FAILED"
    const val PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING =
        "PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING"
    const val PENDING_DEVICE_REVOCATION =
        "PENDING_DEVICE_REVOCATION"
    const val NO_PENDING_DEVICE_REVOCATION =
        "NO_PENDING_DEVICE_REVOCATION"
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

internal enum class DeviceRevokeResolution {
    DEVICE_CLEARED,
    REVOKE_PENDING,
    IGNORE_STALE_REQUEST,
    LOCAL_STATE_UNAVAILABLE,
}

internal fun compensateInvalidDevice(
    credentials: DeviceCredentials,
    revoke: (DeviceCredentials) -> Unit,
    clearIfTokenMatches: (String) -> ClearIfTokenMatchesResult,
): DeviceRevokeResolution {
    fun clearAfterConfirmedRevocation(): DeviceRevokeResolution {
        return try {
            when (clearIfTokenMatches(credentials.token)) {
                ClearIfTokenMatchesResult.CLEARED,
                ClearIfTokenMatchesResult.ABSENT ->
                    DeviceRevokeResolution.DEVICE_CLEARED
                ClearIfTokenMatchesResult.TOKEN_MISMATCH ->
                    DeviceRevokeResolution.IGNORE_STALE_REQUEST
            }
        } catch (_: Exception) {
            DeviceRevokeResolution.LOCAL_STATE_UNAVAILABLE
        }
    }

    return try {
        revoke(credentials)
        clearAfterConfirmedRevocation()
    } catch (error: DialerApiException) {
        if (error.errorCode == "INVALID_DEVICE") {
            clearAfterConfirmedRevocation()
        } else {
            DeviceRevokeResolution.REVOKE_PENDING
        }
    } catch (_: Exception) {
        DeviceRevokeResolution.REVOKE_PENDING
    }
}
