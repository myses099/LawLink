package cn.hlhlawyer.lawlink.dialer

import android.Manifest
import android.app.AppOpsManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.telephony.TelephonyManager
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.util.UUID

internal data class PendingCallLaunch(
    val commandId: String,
    val token: String,
    val phone: String,
    val phoneAccountHandle: PhoneAccountHandle,
)

internal enum class CallLaunchState {
    IDLE,
    PREPARED,
    CLAIMED,
    COMMITTED,
    ACTION_STARTING,
    INVALIDATED,
}

internal enum class CallLaunchInvalidation {
    INVALIDATED,
    COMMITTED,
    ACTION_STARTING,
    STALE,
}

internal object CallLaunchCoordinator {
    private val lock = Any()
    private var expectedCommandId: String? = null
    private var launchToken: String? = null
    private var state = CallLaunchState.IDLE
    private var pending: PendingCallLaunch? = null
    private var failure: CallSetupFailure? = null
    private var dispatched: CallDispatchMarker? = null

    fun prepare(
        commandId: String,
        phone: String,
        phoneAccountHandle: PhoneAccountHandle,
    ): PendingCallLaunch {
        val launch = PendingCallLaunch(
            commandId = commandId,
            token = UUID.randomUUID().toString(),
            phone = phone,
            phoneAccountHandle = phoneAccountHandle,
        )
        synchronized(lock) {
            expectedCommandId = commandId
            launchToken = launch.token
            state = CallLaunchState.PREPARED
            pending = launch
            failure = null
            dispatched = null
        }
        return launch
    }

    fun claim(commandId: String): PendingCallLaunch? {
        synchronized(lock) {
            if (expectedCommandId != commandId) return null
            if (state != CallLaunchState.PREPARED) return null
            if (failure != null) return null
            val current = pending ?: return null
            pending = null
            state = CallLaunchState.CLAIMED
            return current
        }
    }

    fun currentState(
        commandId: String,
        token: String,
    ): CallLaunchState? {
        synchronized(lock) {
            if (
                expectedCommandId != commandId ||
                launchToken != token
            ) {
                return null
            }
            return state
        }
    }

    fun tryCommitDispatch(
        commandId: String,
        token: String,
    ): Boolean {
        synchronized(lock) {
            if (
                expectedCommandId != commandId ||
                launchToken != token ||
                state != CallLaunchState.CLAIMED ||
                failure != null
            ) {
                return false
            }
            state = CallLaunchState.COMMITTED
            return true
        }
    }

    fun invalidateIfUncommitted(
        commandId: String,
        token: String,
    ): CallLaunchInvalidation {
        synchronized(lock) {
            if (
                expectedCommandId != commandId ||
                launchToken != token
            ) {
                return CallLaunchInvalidation.STALE
            }
            return when (state) {
                CallLaunchState.PREPARED,
                CallLaunchState.CLAIMED -> {
                    state = CallLaunchState.INVALIDATED
                    CallLaunchInvalidation.INVALIDATED
                }
                CallLaunchState.COMMITTED ->
                    CallLaunchInvalidation.COMMITTED
                CallLaunchState.ACTION_STARTING ->
                    CallLaunchInvalidation.ACTION_STARTING
                CallLaunchState.INVALIDATED ->
                    CallLaunchInvalidation.INVALIDATED
                CallLaunchState.IDLE ->
                    CallLaunchInvalidation.STALE
            }
        }
    }

    fun tryBeginActionCall(
        commandId: String,
        token: String,
    ): Boolean {
        synchronized(lock) {
            if (
                expectedCommandId != commandId ||
                launchToken != token ||
                state != CallLaunchState.COMMITTED ||
                failure != null
            ) {
                return false
            }
            state = CallLaunchState.ACTION_STARTING
            return true
        }
    }

    fun abortBeforeAction(
        commandId: String,
        token: String,
    ): Boolean {
        synchronized(lock) {
            if (
                expectedCommandId != commandId ||
                launchToken != token
            ) {
                return false
            }
            return when (state) {
                CallLaunchState.PREPARED,
                CallLaunchState.CLAIMED,
                CallLaunchState.COMMITTED,
                CallLaunchState.INVALIDATED -> {
                    state = CallLaunchState.INVALIDATED
                    true
                }
                CallLaunchState.ACTION_STARTING,
                CallLaunchState.IDLE -> false
            }
        }
    }

    fun reportFailure(
        commandId: String,
        token: String,
        errorCode: String,
        message: String,
    ) {
        synchronized(lock) {
            if (
                expectedCommandId != commandId ||
                launchToken != token
            ) {
                return
            }
            if (state == CallLaunchState.INVALIDATED) return
            failure = CallSetupFailure(errorCode, message)
            if (state != CallLaunchState.ACTION_STARTING) {
                state = CallLaunchState.INVALIDATED
            }
        }
    }

    fun consumeFailure(commandId: String): CallSetupFailure? {
        synchronized(lock) {
            if (expectedCommandId != commandId) return null
            val current = failure ?: return null
            failure = null
            return current
        }
    }

    fun reportDispatched(
        marker: CallDispatchMarker,
        token: String,
    ) {
        synchronized(lock) {
            if (
                expectedCommandId != marker.commandId ||
                launchToken != token
            ) {
                return
            }
            if (state != CallLaunchState.ACTION_STARTING) return
            dispatched = marker
        }
    }

    fun consumeDispatched(
        commandId: String,
    ): CallDispatchMarker? {
        synchronized(lock) {
            if (expectedCommandId != commandId) return null
            val current = dispatched ?: return null
            dispatched = null
            return current
        }
    }

    fun clear(commandId: String) {
        synchronized(lock) {
            if (expectedCommandId != commandId) return
            expectedCommandId = null
            launchToken = null
            state = CallLaunchState.IDLE
            pending = null
            failure = null
            dispatched = null
        }
    }
}

class OutgoingCallActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        configureLockScreenPresentation()

        val commandId = intent.getStringExtra(EXTRA_COMMAND_ID)
            ?.trim()
            ?.takeIf(String::isNotEmpty)
        if (commandId == null) {
            finish()
            return
        }
        val launch = CallLaunchCoordinator.claim(commandId)
        if (launch == null) {
            finish()
            return
        }

        val normalizedPhone =
            CallLogMatcher.normalizeNumber(launch.phone)
        if (!CHINA_MOBILE_PATTERN.matches(normalizedPhone)) {
            failAndFinish(
                commandId = commandId,
                token = launch.token,
                errorCode = INVALID_CALL_LAUNCH,
                message = "外呼号码无效，系统电话未打开",
            )
            return
        }

        val permissionFailure = callLaunchPermissionFailure()
        if (permissionFailure != null) {
            failAndFinish(
                commandId = commandId,
                token = launch.token,
                errorCode = permissionFailure.errorCode,
                message = permissionFailure.message,
            )
            return
        }

        val dispatchFenceFailure =
            CallDispatchFencePolicy.evaluate(readCallLineState())
        if (dispatchFenceFailure != null) {
            failAndFinish(
                commandId = commandId,
                token = launch.token,
                errorCode = dispatchFenceFailure.errorCode,
                message = dispatchFenceFailure.message,
            )
            return
        }

        if (
            !CallLaunchCoordinator.tryCommitDispatch(
                commandId,
                launch.token,
            )
        ) {
            finish()
            return
        }

        val dispatchMarkerStore = runCatching {
            CallDispatchMarkerStore(this)
        }.getOrNull()
        if (dispatchMarkerStore == null) {
            failAndFinish(
                commandId = commandId,
                token = launch.token,
                errorCode =
                    CallSetupErrorCodes.CALL_DISPATCH_UNCERTAIN,
                message = "无法创建派发凭据，已暂停自动外呼",
            )
            return
        }
        val dispatchingMarker = runCatching {
            dispatchMarkerStore.begin(commandId, normalizedPhone)
        }.getOrNull()
        if (dispatchingMarker == null) {
            failAndFinish(
                commandId = commandId,
                token = launch.token,
                errorCode =
                    CallSetupErrorCodes.CALL_DISPATCH_UNCERTAIN,
                message = "无法保存派发凭据，已暂停自动外呼",
            )
            return
        }
        if (
            !CallLaunchCoordinator.tryBeginActionCall(
                commandId,
                launch.token,
            )
        ) {
            runCatching { dispatchMarkerStore.clear() }
            finish()
            return
        }
        try {
            startActivity(
                Intent(
                    Intent.ACTION_CALL,
                    Uri.fromParts("tel", normalizedPhone, null),
                )
                    .putExtra(
                        TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE,
                        launch.phoneAccountHandle,
                    )
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
            val dispatchedMarker = runCatching {
                dispatchMarkerStore.markDispatched(
                    dispatchingMarker,
                )
            }.getOrNull()
            if (dispatchedMarker == null) {
                failAndFinish(
                    commandId = commandId,
                    token = launch.token,
                    errorCode =
                        CallSetupErrorCodes
                            .CALL_DISPATCH_UNCERTAIN,
                    message =
                        "系统电话已受理，但无法确认派发状态，已暂停自动外呼",
                )
                return
            }
            CallLaunchCoordinator.reportDispatched(
                dispatchedMarker,
                launch.token,
            )
        } catch (error: Exception) {
            runCatching { dispatchMarkerStore.clear() }
            val failure =
                CallLaunchExceptionPolicy.classify(error)
            failAndFinish(
                commandId = commandId,
                token = launch.token,
                errorCode = failure.errorCode,
                message = failure.message,
            )
            return
        } finally {
            finish()
        }
    }

    private fun readCallLineState(): CallLineState {
        val telephonyManager =
            getSystemService(TelephonyManager::class.java)
                ?: return CallLineState.UNKNOWN
        val state = runCatching {
            telephonyManager.callState
        }.getOrNull()
        return when (state) {
            TelephonyManager.CALL_STATE_IDLE -> CallLineState.IDLE
            TelephonyManager.CALL_STATE_RINGING -> CallLineState.RINGING
            TelephonyManager.CALL_STATE_OFFHOOK -> CallLineState.OFFHOOK
            else -> CallLineState.UNKNOWN
        }
    }

    private fun callLaunchPermissionFailure(): CallSetupFailure? {
        val phonePermissionsGranted = listOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_PHONE_STATE,
        ).all {
            ContextCompat.checkSelfPermission(this, it) ==
                PackageManager.PERMISSION_GRANTED
        }
        if (!phonePermissionsGranted) {
            return CallSetupFailure(
                errorCode =
                    CallSetupErrorCodes.CALL_PERMISSION_REQUIRED,
                message = "请授予电话和通话状态权限后重试",
            )
        }
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            !Settings.canDrawOverlays(this)
        ) {
            return backgroundActivityPermissionFailure()
        }
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE
        ) {
            val notificationManager =
                getSystemService(NotificationManager::class.java)
            if (
                notificationManager == null ||
                !notificationManager.canUseFullScreenIntent()
            ) {
                return CallSetupFailure(
                    errorCode = CallSetupErrorCodes
                        .FULL_SCREEN_INTENT_PERMISSION_REQUIRED,
                    message =
                        "请在系统设置中允许 LawLink 使用全屏通知",
                )
            }
        }
        if (backgroundActivityPermissionStatus(this) == false) {
            return backgroundActivityPermissionFailure()
        }
        return null
    }

    private fun backgroundActivityPermissionFailure() =
        CallSetupFailure(
            errorCode = CallSetupErrorCodes
                .BACKGROUND_ACTIVITY_PERMISSION_REQUIRED,
            message =
                "系统电话未打开，请开启小米“后台弹出界面”权限",
        )

    private fun failAndFinish(
        commandId: String,
        token: String,
        errorCode: String,
        message: String,
    ) {
        CallLaunchCoordinator.reportFailure(
            commandId = commandId,
            token = token,
            errorCode = errorCode,
            message = message,
        )
        DialerRuntimeState.failed(commandId, message)
        finish()
    }

    private fun configureLockScreenPresentation() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                android.view.WindowManager.LayoutParams
                    .FLAG_SHOW_WHEN_LOCKED or
                    android.view.WindowManager.LayoutParams
                        .FLAG_TURN_SCREEN_ON,
            )
        }
    }

    companion object {
        const val ACTION_LAUNCH_CALL =
            "cn.hlhlawyer.lawlink.dialer.LAUNCH_CALL"
        const val EXTRA_COMMAND_ID = "outgoing_call_command_id"
        const val BACKGROUND_ACTIVITY_PERMISSION_REQUIRED =
            CallSetupErrorCodes.BACKGROUND_ACTIVITY_PERMISSION_REQUIRED
        private const val INVALID_CALL_LAUNCH =
            "INVALID_CALL_LAUNCH"
        private val CHINA_MOBILE_PATTERN =
            Regex("^1[3-9]\\d{9}$")
    }
}

internal fun backgroundActivityPermissionStatus(
    context: Context,
): Boolean? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return true
    if (
        !Build.MANUFACTURER.equals("Xiaomi", ignoreCase = true) &&
        !Build.BRAND.equals("Redmi", ignoreCase = true)
    ) {
        return null
    }
    val manager =
        context.getSystemService(AppOpsManager::class.java)
            ?: return null
    val operations = listOf(
        "android:background_start_activity",
        "android:start_activities_from_background",
        "miui:background_start_activity",
    )
    val modes = operations.mapNotNull { operation ->
        runCatching {
            manager.unsafeCheckOpNoThrow(
                operation,
                context.applicationInfo.uid,
                context.packageName,
            )
        }.getOrNull()
    }.filter { it != AppOpsManager.MODE_DEFAULT }
    if (modes.isEmpty()) return null
    return modes.any {
        it == AppOpsManager.MODE_ALLOWED ||
            it == AppOpsManager.MODE_FOREGROUND
    }
}
