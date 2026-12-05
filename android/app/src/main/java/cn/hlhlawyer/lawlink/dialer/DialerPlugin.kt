package cn.hlhlawyer.lawlink.dialer

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.ContextCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.util.concurrent.Executors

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
                val result = DialerApi(serverUrl).pair(
                    code = code,
                    deviceName = deviceName,
                    appVersion = BuildConfig.VERSION_NAME,
                )
                DialerSecureStore(context).save(result.credentials)
                val payload = JSObject()
                payload.put("deviceId", result.credentials.deviceId)
                payload.put("deviceName", result.deviceName)
                call.resolve(payload)
            } catch (error: Exception) {
                call.reject(
                    error.message ?: "设备配对失败",
                    "PAIR_FAILED",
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
        call.resolve(payload)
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
        call.resolve(payload)
    }

    @PluginMethod
    fun start(call: PluginCall) {
        if (DialerSecureStore(context).load() == null) {
            call.reject("请先完成设备配对", "NOT_PAIRED")
            return
        }
        if (!allRequiredPermissionsGranted()) {
            call.reject(
                "请先授予电话、通话记录和通知权限",
                "PERMISSION_REQUIRED",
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
        context.stopService(
            Intent(context, OutboundDialService::class.java),
        )
        DialerSecureStore(context).clear()
        call.resolve()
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

    override fun handleOnDestroy() {
        executor.shutdownNow()
        super.handleOnDestroy()
    }
}
