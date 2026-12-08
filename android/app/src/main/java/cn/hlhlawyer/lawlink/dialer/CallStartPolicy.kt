package cn.hlhlawyer.lawlink.dialer

internal sealed interface CallStartDecision {
    data object Wait : CallStartDecision
    data object Active : CallStartDecision

    data class Timeout(
        val technicalResult: String,
        val failureCode: String,
        val durationSeconds: Int,
        val message: String,
    ) : CallStartDecision
}

internal object CallStartPolicy {
    const val IDLE_TIMEOUT_MILLIS = 10_000L

    fun evaluate(
        isIdle: Boolean,
        elapsedMillis: Long,
    ): CallStartDecision {
        if (!isIdle) return CallStartDecision.Active
        if (elapsedMillis >= IDLE_TIMEOUT_MILLIS) {
            return CallStartDecision.Timeout(
                technicalResult = "FAILED",
                failureCode = "SYSTEM_DIALER_NOT_OPENED",
                durationSeconds = 0,
                message =
                    "系统电话未打开，请开启小米“后台弹出界面”权限",
            )
        }
        return CallStartDecision.Wait
    }
}
