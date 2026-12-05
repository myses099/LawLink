package cn.hlhlawyer.lawlink.dialer

object CallMonitorPolicy {
    fun shouldWaitForIdle(observedActive: Boolean): Boolean {
        return observedActive
    }

    fun isIdempotentProgressConflict(
        event: String,
        error: DialerApiException,
    ): Boolean {
        return event == "CALL_ENDED" &&
            error.statusCode == 409 &&
            error.errorCode == "ILLEGAL_COMMAND_TRANSITION"
    }
}
