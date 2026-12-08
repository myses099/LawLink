package cn.hlhlawyer.lawlink.dialer

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

internal data class CallSetupFailure(
    val errorCode: String,
    val message: String,
)

internal object CallSetupErrorCodes {
    const val SYSTEM_DIALER_NOT_OPENED =
        "SYSTEM_DIALER_NOT_OPENED"
    const val BACKGROUND_ACTIVITY_PERMISSION_REQUIRED =
        "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED"
    const val LINE_BUSY = "LINE_BUSY"
    const val DEFAULT_CALL_ACCOUNT_REQUIRED =
        "DEFAULT_CALL_ACCOUNT_REQUIRED"
    const val FULL_SCREEN_INTENT_PERMISSION_REQUIRED =
        "FULL_SCREEN_INTENT_PERMISSION_REQUIRED"
    const val CALL_PERMISSION_REQUIRED =
        "CALL_PERMISSION_REQUIRED"
    const val NO_DIALER_HANDLER = "NO_DIALER_HANDLER"
    const val CALL_STATE_UNAVAILABLE =
        "CALL_STATE_UNAVAILABLE"
    const val CALL_DISPATCH_UNCERTAIN =
        "CALL_DISPATCH_UNCERTAIN"
}

internal object CallSetupFailurePolicy {
    private val fencingCodes = setOf(
        CallSetupErrorCodes.SYSTEM_DIALER_NOT_OPENED,
        CallSetupErrorCodes.BACKGROUND_ACTIVITY_PERMISSION_REQUIRED,
        CallSetupErrorCodes.LINE_BUSY,
        CallSetupErrorCodes.DEFAULT_CALL_ACCOUNT_REQUIRED,
        CallSetupErrorCodes.FULL_SCREEN_INTENT_PERMISSION_REQUIRED,
        CallSetupErrorCodes.CALL_PERMISSION_REQUIRED,
        CallSetupErrorCodes.NO_DIALER_HANDLER,
        CallSetupErrorCodes.CALL_STATE_UNAVAILABLE,
        CallSetupErrorCodes.CALL_DISPATCH_UNCERTAIN,
    )

    fun isFencingFailure(errorCode: String?): Boolean {
        return errorCode in fencingCodes
    }
}

internal object DefaultCallAccountPolicy {
    fun failure(
        hasDefaultOutgoingAccount: Boolean,
    ): CallSetupFailure? {
        if (hasDefaultOutgoingAccount) return null
        return CallSetupFailure(
            errorCode =
                CallSetupErrorCodes.DEFAULT_CALL_ACCOUNT_REQUIRED,
            message =
                "未设置默认拨号卡，请先在系统电话中设置默认 SIM",
        )
    }
}

internal object CallLaunchExceptionPolicy {
    fun classify(error: Throwable): CallSetupFailure {
        return when (error) {
            is SecurityException -> CallSetupFailure(
                errorCode = CallSetupErrorCodes.CALL_PERMISSION_REQUIRED,
                message = "缺少电话权限，请允许电话和通话状态权限",
            )
            is ActivityNotFoundException -> CallSetupFailure(
                errorCode = CallSetupErrorCodes.NO_DIALER_HANDLER,
                message = "系统没有可用的电话应用，请启用系统电话",
            )
            else -> CallSetupFailure(
                errorCode = CallSetupErrorCodes
                    .BACKGROUND_ACTIVITY_PERMISSION_REQUIRED,
                message =
                    "系统电话未打开，请检查小米“后台弹出界面”和悬浮窗权限",
            )
        }
    }
}

internal object NotificationPreflightPolicy {
    fun evaluate(
        postNotificationsGranted: Boolean,
        notificationsEnabled: Boolean,
        channelPresent: Boolean,
        channelImportance: Int?,
        fullScreenIntentAllowed: Boolean?,
    ): CallSetupFailure? {
        if (!postNotificationsGranted || !notificationsEnabled) {
            return failure(
                "请授予通知权限并将外呼通知设为高优先级",
            )
        }
        if (
            !channelPresent ||
            channelImportance != NotificationManager.IMPORTANCE_HIGH
        ) {
            return failure(
                "请将“LawLink 系统电话启动”通知设为高优先级",
            )
        }
        if (fullScreenIntentAllowed == false) {
            return failure(
                "请在系统设置中允许 LawLink 使用全屏通知",
            )
        }
        return null
    }

    private fun failure(message: String) = CallSetupFailure(
        errorCode =
            CallSetupErrorCodes.FULL_SCREEN_INTENT_PERMISSION_REQUIRED,
        message = message,
    )
}

internal object OutgoingCallNotifications {
    const val SERVICE_CHANNEL_ID = "lawlink_outbound_calls"
    const val OUTGOING_CHANNEL_ID = "lawlink_outgoing_call"

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager =
            context.getSystemService(NotificationManager::class.java)
        val serviceChannel = NotificationChannel(
            SERVICE_CHANNEL_ID,
            "LawLink 外呼服务",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "保持受控外呼服务和当前通话状态"
            setShowBadge(false)
        }
        val outgoingCallChannel = NotificationChannel(
            OUTGOING_CHANNEL_ID,
            "LawLink 系统电话启动",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "从后台显示受控全屏通知并拉起系统电话"
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(serviceChannel)
        manager.createNotificationChannel(outgoingCallChannel)
    }

    fun preflight(context: Context): CallSetupFailure? {
        ensureChannels(context)
        val manager = NotificationManagerCompat.from(context)
        val postNotificationsGranted =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED
        val channel =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                manager.getNotificationChannel(OUTGOING_CHANNEL_ID)
            } else {
                null
            }
        val fullScreenIntentAllowed =
            if (
                Build.VERSION.SDK_INT >=
                Build.VERSION_CODES.UPSIDE_DOWN_CAKE
            ) {
                context.getSystemService(
                    NotificationManager::class.java,
                )?.canUseFullScreenIntent()
            } else {
                null
            }
        return NotificationPreflightPolicy.evaluate(
            postNotificationsGranted = postNotificationsGranted,
            notificationsEnabled = manager.areNotificationsEnabled(),
            channelPresent =
                Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
                    channel != null,
            channelImportance =
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                    NotificationManager.IMPORTANCE_HIGH
                } else {
                    channel?.importance
                },
            fullScreenIntentAllowed = fullScreenIntentAllowed,
        )
    }
}
