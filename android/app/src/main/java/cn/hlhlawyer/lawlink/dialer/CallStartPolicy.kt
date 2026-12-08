package cn.hlhlawyer.lawlink.dialer

internal enum class CallLineState {
    IDLE,
    RINGING,
    OFFHOOK,
}

internal sealed interface CallStartDecision {
    data object Wait : CallStartDecision
    data object Active : CallStartDecision

    data class Failed(
        val failure: CallSetupFailure,
        val durationSeconds: Int = 0,
    ) : CallStartDecision
}

internal object CallStartPolicy {
    const val IDLE_TIMEOUT_MILLIS = 10_000L

    fun evaluateInitial(state: CallLineState): CallStartDecision {
        if (state == CallLineState.IDLE) {
            return CallStartDecision.Wait
        }
        return CallStartDecision.Failed(lineBusyFailure())
    }

    fun evaluateAfterLaunch(
        state: CallLineState,
        elapsedMillis: Long,
    ): CallStartDecision {
        return when (state) {
            CallLineState.OFFHOOK -> CallStartDecision.Active
            CallLineState.RINGING ->
                CallStartDecision.Failed(lineBusyFailure())
            CallLineState.IDLE ->
                if (elapsedMillis >= IDLE_TIMEOUT_MILLIS) {
                    CallStartDecision.Failed(
                        failure = CallSetupFailure(
                            errorCode = CallSetupErrorCodes
                                .SYSTEM_DIALER_NOT_OPENED,
                            message = "未确认启动，已暂停防止连拨",
                        ),
                    )
                } else {
                    CallStartDecision.Wait
                }
        }
    }

    private fun lineBusyFailure() = CallSetupFailure(
        errorCode = CallSetupErrorCodes.LINE_BUSY,
        message = "线路正忙，已暂停防止连拨",
    )
}
