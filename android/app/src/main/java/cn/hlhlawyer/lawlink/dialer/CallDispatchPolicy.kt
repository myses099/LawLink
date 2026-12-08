package cn.hlhlawyer.lawlink.dialer

import android.content.Context

internal data class CallDispatchMarker(
    val commandId: String,
    val dispatchedAtMillis: Long,
    val phone: String,
)

internal object CallDispatchFencePolicy {
    const val DISPATCH_CONFIRM_TIMEOUT_MILLIS = 10_000L

    fun evaluate(state: CallLineState): CallSetupFailure? {
        return when (state) {
            CallLineState.IDLE -> null
            CallLineState.RINGING,
            CallLineState.OFFHOOK -> CallSetupFailure(
                errorCode = CallSetupErrorCodes.LINE_BUSY,
                message = "线路正忙，已暂停防止连拨",
            )
            CallLineState.UNKNOWN -> CallSetupFailure(
                errorCode =
                    CallSetupErrorCodes.CALL_STATE_UNAVAILABLE,
                message = "无法读取电话线路状态，已暂停自动外呼",
            )
        }
    }
}

internal object CallDispatchMarkerPolicy {
    fun canRecover(
        marker: CallDispatchMarker?,
        serverCommandId: String?,
    ): Boolean {
        return marker != null &&
            serverCommandId != null &&
            marker.commandId == serverCommandId
    }

    fun matches(
        marker: CallDispatchMarker?,
        commandId: String,
        phone: String,
    ): Boolean {
        return marker != null &&
            marker.commandId == commandId &&
            marker.phone == phone &&
            marker.dispatchedAtMillis > 0L
    }
}

internal class CallDispatchMarkerStore(context: Context) {
    private val preferences = context.getSharedPreferences(
        PREFERENCES_NAME,
        Context.MODE_PRIVATE,
    )

    fun save(marker: CallDispatchMarker): Boolean {
        return preferences.edit()
            .putString(KEY_COMMAND_ID, marker.commandId)
            .putLong(KEY_DISPATCHED_AT, marker.dispatchedAtMillis)
            .putString(KEY_PHONE, marker.phone)
            .commit()
    }

    fun load(): CallDispatchMarker? {
        val commandId =
            preferences.getString(KEY_COMMAND_ID, null)
                ?.trim()
                ?.takeIf(String::isNotEmpty)
                ?: return null
        val dispatchedAt =
            preferences.getLong(KEY_DISPATCHED_AT, 0L)
        val phone =
            preferences.getString(KEY_PHONE, null)
                ?.trim()
                ?.takeIf(String::isNotEmpty)
                ?: return null
        if (dispatchedAt <= 0L) return null
        return CallDispatchMarker(
            commandId = commandId,
            dispatchedAtMillis = dispatchedAt,
            phone = phone,
        )
    }

    fun clear() {
        preferences.edit().clear().commit()
    }

    companion object {
        private const val PREFERENCES_NAME =
            "lawlink_call_dispatch"
        private const val KEY_COMMAND_ID = "command_id"
        private const val KEY_DISPATCHED_AT = "dispatched_at"
        private const val KEY_PHONE = "phone"
    }
}
