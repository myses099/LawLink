package cn.hlhlawyer.lawlink.dialer

import android.Manifest
import android.app.AppOpsManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.util.concurrent.Executors

internal fun pairWithDeviceIdentity(
    fingerprintProvider: () -> String,
    pairRequest: (String) -> PairResult,
): PairResult {
    val fingerprintHash = fingerprintProvider()
    return pairRequest(fingerprintHash)
}

internal data class DialerPairingFailure(
    val message: String,
    val errorCode: String,
    val retryable: Boolean,
    val statusCode: Int? = null,
    val retryAfterMillis: Long? = null,
)

internal fun pairingFailureFrom(
    error: Exception,
): DialerPairingFailure {
    return when (error) {
        is DialerApiException -> DialerPairingFailure(
            message = error.message
                ?.takeIf(String::isNotBlank)
                ?: "设备配对失败",
            errorCode = error.errorCode
                ?.takeIf(String::isNotBlank)
                ?: "PAIR_FAILED",
            retryable = error.retryable,
            statusCode = error.statusCode,
            retryAfterMillis = error.retryAfterMillis,
        )
        is DeviceIdentityException -> DialerPairingFailure(
            message = error.message
                ?.takeIf(String::isNotBlank)
                ?: "无法读取设备指纹，请稍后重试",
            errorCode = error.code,
            retryable = false,
        )
        else -> DialerPairingFailure(
            message = error.message
                ?.takeIf(String::isNotBlank)
                ?: "设备配对失败",
            errorCode = "PAIR_FAILED",
            retryable = false,
        )
    }
}

internal fun pairingFailureData(
    failure: DialerPairingFailure,
): JSObject {
    val data = JSObject()
        .put("errorCode", failure.errorCode)
        .put("message", failure.message)
        .put("retryable", failure.retryable)
    failure.statusCode?.let { data.put("statusCode", it) }
    failure.retryAfterMillis?.let {
        data.put("retryAfterMillis", it)
    }
    return data
}

internal fun shouldClearPairingAfterRevokeFailure(
    error: Exception,
): Boolean {
    return error is DialerApiException &&
        (error.statusCode == 401 || error.errorCode == "INVALID_DEVICE")
}

internal fun clearPairingFailureFrom(
    error: Exception,
): DialerPairingFailure {
    val failure = pairingFailureFrom(error)
    val retryable =
        error !is DialerApiException ||
            error.retryable ||
            error.statusCode == null ||
            error.statusCode >= 500
    return failure.copy(
        message = if (retryable) {
            "设备尚未解绑，请检查网络后重试"
        } else {
            failure.message
        },
        errorCode = if (retryable) {
            "REVOKE_RETRYABLE"
        } else {
            failure.errorCode
        },
        retryable = retryable,
    )
}

internal fun revokeThenClearPairing(
    credentials: DeviceCredentials?,
    revoke: (DeviceCredentials) -> Unit,
    clearLocal: () -> Unit,
    stopService: () -> Unit,
): DialerPairingFailure? {
    if (credentials != null) {
        try {
            revoke(credentials)
        } catch (error: Exception) {
            if (!shouldClearPairingAfterRevokeFailure(error)) {
                return clearPairingFailureFrom(error)
            }
        }
    }
    clearLocal()
    stopService()
    return null
}

@CapacitorPlugin(
    name = "LawLinkDialer",
    permissions = [
        Permission(
            alias = "phone",
            strings = [
                Manifest.permission.CALL_PHONE,
                Manifest.permission.READ_PHONE_STATE,
                Manifest.permission.READ_CALL_LOG,
            ],
        ),
        Permission(
            alias = "notifications",
            strings = [Manifest.permission.POST_NOTIFICATIONS],
        ),
    ],
)
class DialerPlugin : Plugin() {
    private val executor = Executors.newSingleThreadExecutor()

    @PluginMethod
    fun pair(call: PluginCall) {
        val serverUrl = call.getString("serverUrl")?.trim().orEmpty()
        val code = call.getString("code")
            ?.trim()
            ?.uppercase()
            .orEmpty()
        val deviceName = call.getString("deviceName")
            ?.trim()
            ?.takeIf(String::isNotBlank)
            ?: "${Build.MANUFACTURER} ${Build.MODEL}".trim()
        if (serverUrl.isBlank() || code.isBlank()) {
            call.reject("请填写服务器地址和配对码", "INVALID_INPUT")
            return
        }
        executor.execute {
            try {
                val result = pairWithDeviceIdentity(
                    fingerprintProvider = {
                        DeviceIdentity.fingerprint(context)
                    },
                    pairRequest = { fingerprintHash ->
                        DialerApi(serverUrl).pair(
                            code = code,
                            deviceName = deviceName,
                            appVersion = BuildConfig.VERSION_NAME,
                            fingerprintHash = fingerprintHash,
                        )
                    },
                )
                DialerSecureStore(context).save(result.credentials)
                val payload = JSObject()
                payload.put("deviceId", result.credentials.deviceId)
                payload.put("deviceName", result.deviceName)
                call.resolve(payload)
            } catch (error: Exception) {
                val failure = pairingFailureFrom(error)
                call.reject(
                    failure.message,
                    failure.errorCode,
                    pairingFailureData(failure),
                )
            }
        }
    }

    @PluginMethod
    fun status(call: PluginCall) {
        val credentials = DialerSecureStore(context).load()
        val payload = JSObject()
        payload.put("paired", credentials != null)
        payload.put("deviceId", credentials?.deviceId)
        payload.put("serverUrl", credentials?.serverUrl)
        payload.put("serviceRunning", OutboundDialService.isRunning())
        payload.put("permissionsGranted", allRequiredPermissionsGranted())
        payload.put(
            "callLogGranted",
            isPermissionGranted(Manifest.permission.READ_CALL_LOG),
        )
        payload.put(
            "backgroundDialGranted",
            hasBackgroundDialPermission(),
        )
        backgroundActivityPermissionStatus()?.let {
            payload.put("backgroundActivityGranted", it)
        }
        val runtime = DialerRuntimeState.snapshot()
        if (runtime.commandId != null) {
            payload.put(
                "activeCall",
                JSObject()
                    .put("commandId", runtime.commandId)
                    .put("clientName", runtime.clientName)
                    .put("phoneLast4", runtime.phoneLast4)
                    .put("phase", runtime.phase)
                    .put("technicalResult", runtime.technicalResult)
                    .put("startedAtMillis", runtime.startedAtMillis)
                    .put("endedAtMillis", runtime.endedAtMillis)
                    .put("message", runtime.message)
                    .put("updatedAtMillis", runtime.updatedAtMillis),
            )
        }
        call.resolve(payload)
    }

    @PluginMethod
    fun deviceFingerprint(call: PluginCall) {
        try {
            val payload = JSObject()
            payload.put(
                "fingerprintHash",
                DeviceIdentity.fingerprint(context),
            )
            call.resolve(payload)
        } catch (_: Exception) {
            call.reject(
                "无法读取设备指纹，请稍后重试",
                DeviceIdentityException.DEVICE_FINGERPRINT_UNAVAILABLE,
            )
        }
    }

    @PluginMethod
    fun requestDialerPermissions(call: PluginCall) {
        requestPermissionForAliases(
            arrayOf("phone", "notifications"),
            call,
            "permissionResult",
        )
    }

    @PermissionCallback
    fun permissionResult(call: PluginCall) {
        if (!allRequiredPermissionsGranted()) {
            call.reject(
                "请授予电话和通知权限",
                "PERMISSION_REQUIRED",
            )
            return
        }
        val payload = JSObject()
        payload.put(
            "callLogGranted",
            isPermissionGranted(Manifest.permission.READ_CALL_LOG),
        )
        payload.put(
            "backgroundDialGranted",
            hasBackgroundDialPermission(),
        )
        call.resolve(payload)
    }

    @PluginMethod
    fun openBackgroundDialSettings(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.resolve()
            return
        }
        runCatching {
            val intent = if (!hasBackgroundDialPermission()) {
                Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:${context.packageName}"),
                )
            } else if (
                Build.MANUFACTURER.equals("Xiaomi", ignoreCase = true) ||
                Build.BRAND.equals("Redmi", ignoreCase = true)
            ) {
                Intent("miui.intent.action.APP_PERM_EDITOR")
                    .putExtra("extra_pkgname", context.packageName)
                    .putExtra("packagename", context.packageName)
            } else {
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:${context.packageName}"),
                )
            }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
        }.onSuccess {
            call.resolve()
        }.onFailure {
            call.reject(
                "无法打开后台拨号权限设置",
                "SETTINGS_UNAVAILABLE",
            )
        }
    }

    @PluginMethod
    fun start(call: PluginCall) {
        if (DialerSecureStore(context).load() == null) {
            call.reject("请先完成设备配对", "NOT_PAIRED")
            return
        }
        if (!allRequiredPermissionsGranted()) {
            call.reject(
                "请先授予电话和通知权限",
                "PERMISSION_REQUIRED",
            )
            return
        }
        if (!hasBackgroundDialPermission()) {
            call.reject(
                "请先开启“显示在其他应用上层”权限，允许回到电脑端后自动拨号",
                "BACKGROUND_DIAL_PERMISSION_REQUIRED",
            )
            return
        }
        if (backgroundActivityPermissionStatus() == false) {
            call.reject(
                "请先开启小米“后台弹出界面”权限，允许 App 从后台拉起系统电话",
                "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
            )
            return
        }
        val intent = Intent(context, OutboundDialService::class.java)
            .setAction(OutboundDialService.ACTION_START)
        ContextCompat.startForegroundService(context, intent)
        call.resolve()
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        context.startService(
            Intent(context, OutboundDialService::class.java)
                .setAction(OutboundDialService.ACTION_STOP),
        )
        context.stopService(
            Intent(context, OutboundDialService::class.java),
        )
        call.resolve()
    }

    @PluginMethod
    fun clearPairing(call: PluginCall) {
        executor.execute {
            val secureStore = DialerSecureStore(context)
            val failure = try {
                revokeThenClearPairing(
                    credentials = secureStore.load(),
                    revoke = { credentials ->
                        DialerApi(credentials.serverUrl)
                            .revoke(credentials)
                    },
                    clearLocal = { secureStore.clear() },
                    stopService = {
                        context.stopService(
                            Intent(
                                context,
                                OutboundDialService::class.java,
                            ),
                        )
                    },
                )
            } catch (error: Exception) {
                clearPairingFailureFrom(error)
            }
            if (failure == null) {
                call.resolve()
            } else {
                call.reject(
                    failure.message,
                    failure.errorCode,
                    pairingFailureData(failure),
                )
            }
        }
    }

    private fun allRequiredPermissionsGranted(): Boolean {
        val required = mutableListOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_PHONE_STATE,
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            required += Manifest.permission.POST_NOTIFICATIONS
        }
        return required.all(::isPermissionGranted)
    }

    private fun isPermissionGranted(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(context, permission) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun hasBackgroundDialPermission(): Boolean {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.Q ||
            Settings.canDrawOverlays(context)
    }

    private fun backgroundActivityPermissionStatus(): Boolean? {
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

    override fun handleOnDestroy() {
        executor.shutdownNow()
        super.handleOnDestroy()
    }
}
