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
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

internal fun formatDialerDeviceName(
    manufacturer: String,
    model: String,
    androidRelease: String,
): String {
    val device = listOf(manufacturer.trim(), model.trim())
        .filter(String::isNotBlank)
        .joinToString(" ")
    val android = androidRelease.trim()
        .takeIf(String::isNotBlank)
        ?.let { "Android $it" }
    return listOf(device, android)
        .filterNotNull()
        .filter(String::isNotBlank)
        .joinToString(" · ")
        .take(100)
}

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
        is DialerSecureStoreException -> DialerPairingFailure(
            message = error.message
                ?.takeIf(String::isNotBlank)
                ?: "本地设备凭证不可用",
            errorCode = DialErrorPolicy
                .PAIRING_LOCAL_STORAGE_FAILED,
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

internal fun sessionFailureFrom(
    error: Exception,
    fallbackCode: String,
    fallbackMessage: String,
): DialerPairingFailure {
    if (error is DialerApiException) {
        return DialerPairingFailure(
            message = error.message
                ?.takeIf(String::isNotBlank)
                ?: fallbackMessage,
            errorCode = error.errorCode
                ?.takeIf(String::isNotBlank)
                ?: fallbackCode,
            retryable = error.retryable,
            statusCode = error.statusCode,
            retryAfterMillis = error.retryAfterMillis,
        )
    }
    if (error is DialerSecureStoreException) {
        return DialerPairingFailure(
            message = error.message
                ?.takeIf(String::isNotBlank)
                ?: "本地设备凭证不可用",
            errorCode = error.code
                .takeIf(String::isNotBlank)
                ?: DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
            retryable = false,
        )
    }
    return DialerPairingFailure(
        message = error.message
            ?.takeIf(String::isNotBlank)
            ?: fallbackMessage,
        errorCode = fallbackCode,
        retryable = false,
    )
}

internal fun sessionFailureData(
    failure: DialerPairingFailure,
): JSObject = pairingFailureData(failure)

internal fun dialSessionResponseData(
    session: DialSessionSummary?,
): JSObject {
    val payload = JSObject()
    if (session == null) {
        payload.put("session", JSONObject.NULL)
    } else {
        payload.put(
            "session",
            JSObject()
                .put("status", session.status)
                .put("pauseReason", session.pauseReason)
                .put("currentCommandId", session.currentCommandId),
        )
    }
    return payload
}

internal fun dialSessionStatusData(
    status: DialSessionStatus,
): JSObject {
    return dialSessionResponseData(status.session)
        .put("deviceOnline", status.deviceOnline)
}

internal fun shouldClearPairingAfterRevokeFailure(
    error: Exception,
): Boolean {
    return error is DialerApiException &&
        error.errorCode == "INVALID_DEVICE"
}

internal fun clearPairingFailureFrom(
    error: Exception,
): DialerPairingFailure {
    if (error is DialerSecureStoreException) {
        return DialerPairingFailure(
            message = "本地设备凭证不可用，无法完成解绑",
            errorCode = DialErrorPolicy.REVOKE_LOCAL_STATE_UNAVAILABLE,
            retryable = false,
        )
    }
    if (error is DialerApiException) {
        val authAction =
            DialErrorPolicy.authenticationFailureAction(error)
        if (
            authAction ==
            DialerAuthFailureAction.AUTH_CONFIGURATION_ERROR
        ) {
            return DialerPairingFailure(
                message = "服务端认证配置异常，设备凭证已保留",
                errorCode = DialErrorPolicy.AUTH_CONFIGURATION_ERROR,
                retryable = false,
                statusCode = error.statusCode,
            )
        }
    }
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

internal class DialerPairingGate {
    private val blocked = AtomicBoolean(false)

    fun blockForUnbind() {
        blocked.set(true)
    }

    fun releaseAfterUnbind() {
        blocked.set(false)
    }

    fun isBlocked(): Boolean = blocked.get()
}

internal val dialerPairingGate = DialerPairingGate()

internal fun pairingStartFailure(
    gate: DialerPairingGate,
    serviceActive: Boolean,
): DialerPairingFailure? {
    if (!gate.isBlocked() && !serviceActive) return null
    return DialerPairingFailure(
        message = "外呼后台服务尚未完全停止，暂不能重新配对",
        errorCode =
            DialErrorPolicy.PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED,
        retryable = true,
    )
}

internal fun awaitServiceStopped(
    timeoutMillis: Long = 2_500L,
    pollMillis: Long = 50L,
    nowMillis: () -> Long = {
        System.nanoTime() / 1_000_000L
    },
    sleep: (Long) -> Unit = { Thread.sleep(it) },
    isServiceActive: () -> Boolean,
): Boolean {
    val deadline = nowMillis() + timeoutMillis.coerceAtLeast(0L)
    while (isServiceActive()) {
        val remaining = deadline - nowMillis()
        if (remaining <= 0L) return false
        sleep(pollMillis.coerceIn(1L, remaining))
    }
    return true
}

internal fun pairAfterStoragePreflight(
    storagePreflight: () -> Unit,
    pairRequest: () -> PairResult,
): PairResult {
    storagePreflight()
    return pairRequest()
}

internal data class PairingCompensationDiagnostic(
    val attempts: Int,
    val errorCode: String,
    val retryable: Boolean,
)

private data class PendingDeviceRevocationRecord(
    val credentials: DeviceCredentials,
    val attempts: Int,
    val errorCode: String,
    val retryable: Boolean,
) {
    override fun toString(): String {
        return "PendingDeviceRevocationRecord(" +
            "credentials=$credentials, " +
            "attempts=$attempts, " +
            "errorCode=$errorCode, " +
            "retryable=$retryable)"
    }
}

internal object DialerPairingCompensationState {
    private val pending =
        AtomicReference<PendingDeviceRevocationRecord?>(null)

    fun snapshot(): PairingCompensationDiagnostic? {
        return pending.get()?.let { record ->
            PairingCompensationDiagnostic(
                attempts = record.attempts,
                errorCode = record.errorCode,
                retryable = record.retryable,
            )
        }
    }

    fun pendingCredentials(): DeviceCredentials? {
        return pending.get()?.credentials
    }

    fun recordPending(
        credentials: DeviceCredentials,
        attempts: Int,
    ) {
        pending.set(
            PendingDeviceRevocationRecord(
                credentials = credentials,
                attempts = attempts,
                errorCode = DialErrorPolicy
                    .PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING,
                retryable = true,
            ),
        )
    }

    fun markRetryFailed() {
        while (true) {
            val record = pending.get() ?: return
            if (
                pending.compareAndSet(
                    record,
                    record.copy(
                        attempts = record.attempts + 1,
                        errorCode =
                            DialErrorPolicy.PENDING_DEVICE_REVOCATION,
                        retryable = true,
                    ),
                )
            ) {
                return
            }
        }
    }

    fun clear() {
        pending.set(null)
    }
}

internal enum class PendingRevocationRetryStatus {
    RESOLVED,
    PENDING,
    NO_PENDING,
}

internal data class PendingRevocationRetryResult(
    val status: PendingRevocationRetryStatus,
    val errorCode: String? = null,
    val localErrorCode: String? = null,
    val retryable: Boolean = false,
)

internal fun pendingRevocationStatusData(
    snapshot: PairingCompensationDiagnostic,
): JSObject {
    return JSObject()
        .put("attempts", snapshot.attempts)
        .put("errorCode", snapshot.errorCode)
        .put("retryable", snapshot.retryable)
}

internal data class DialerStatusDataInput(
    val localStateAvailable: Boolean,
    val localStateErrorCode: String?,
    val paired: Boolean,
    val accountName: String? = null,
    val serviceRunning: Boolean,
    val permissionsGranted: Boolean,
    val callLogGranted: Boolean,
    val backgroundDialGranted: Boolean,
    val backgroundActivityGranted: Boolean?,
    val pendingDeviceRevocation: PairingCompensationDiagnostic?,
)

internal fun buildDialerStatusData(
    input: DialerStatusDataInput,
): JSObject {
    val payload = JSObject()
        .put("localStateAvailable", input.localStateAvailable)
        .put("paired", input.paired)
        .put("serviceRunning", input.serviceRunning)
        .put("permissionsGranted", input.permissionsGranted)
        .put("callLogGranted", input.callLogGranted)
        .put("backgroundDialGranted", input.backgroundDialGranted)
    input.localStateErrorCode?.let {
        payload.put("localStateErrorCode", it)
    }
    input.accountName?.trim()
        ?.takeIf(String::isNotBlank)
        ?.let { payload.put("accountName", it.take(100)) }
    input.backgroundActivityGranted?.let {
        payload.put("backgroundActivityGranted", it)
    }
    input.pendingDeviceRevocation?.let {
        payload.put(
            "pendingDeviceRevocation",
            pendingRevocationStatusData(it),
        )
    }
    return payload
}

internal fun retryPendingDeviceRevocation(
    gate: DialerPairingGate,
    revoke: (DeviceCredentials) -> Unit,
    clearIfTokenMatches: (String) -> ClearIfTokenMatchesResult,
): PendingRevocationRetryResult {
    val credentials =
        DialerPairingCompensationState.pendingCredentials()
            ?: return PendingRevocationRetryResult(
                status = PendingRevocationRetryStatus.NO_PENDING,
                errorCode = DialErrorPolicy
                    .NO_PENDING_DEVICE_REVOCATION,
            )

    fun resolve(): PendingRevocationRetryResult {
        val clearResult = try {
            clearIfTokenMatches(credentials.token)
        } catch (_: Exception) {
            DialerPairingCompensationState.markRetryFailed()
            gate.blockForUnbind()
            return PendingRevocationRetryResult(
                status = PendingRevocationRetryStatus.PENDING,
                errorCode =
                    DialErrorPolicy.PENDING_DEVICE_REVOCATION,
                localErrorCode =
                    DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                retryable = true,
            )
        }
        return when (clearResult) {
            ClearIfTokenMatchesResult.CLEARED,
            ClearIfTokenMatchesResult.ABSENT,
            ClearIfTokenMatchesResult.TOKEN_MISMATCH -> {
                DialerPairingCompensationState.clear()
                gate.releaseAfterUnbind()
                PendingRevocationRetryResult(
                    status = PendingRevocationRetryStatus.RESOLVED,
                    retryable = false,
                )
            }
        }
    }

    return try {
        revoke(credentials)
        resolve()
    } catch (error: DialerApiException) {
        if (error.errorCode == "INVALID_DEVICE") {
            resolve()
        } else {
            DialerPairingCompensationState.markRetryFailed()
            gate.blockForUnbind()
            PendingRevocationRetryResult(
                status = PendingRevocationRetryStatus.PENDING,
                errorCode =
                    DialErrorPolicy.PENDING_DEVICE_REVOCATION,
                retryable = true,
            )
        }
    } catch (_: Exception) {
        DialerPairingCompensationState.markRetryFailed()
        gate.blockForUnbind()
        PendingRevocationRetryResult(
            status = PendingRevocationRetryStatus.PENDING,
            errorCode = DialErrorPolicy.PENDING_DEVICE_REVOCATION,
            retryable = true,
        )
    }
}

internal fun pendingClearPairingFailure(): DialerPairingFailure? {
    val snapshot = DialerPairingCompensationState.snapshot()
        ?: return null
    return DialerPairingFailure(
        message = "服务器设备撤销仍待处理，请先重试或到电脑端撤销",
        errorCode = DialErrorPolicy.PENDING_DEVICE_REVOCATION,
        retryable = false,
    )
}

internal enum class PairingSaveCompensationStatus {
    REVOKED,
    REVOKE_PENDING,
}

internal data class PairingSaveCompensationResult(
    val status: PairingSaveCompensationStatus,
    val attempts: Int,
)

internal fun compensatePairingSaveFailure(
    credentials: DeviceCredentials,
    revoke: (DeviceCredentials) -> Unit,
    maxAttempts: Int = 3,
    retryDelays: List<Long> = listOf(100L, 250L),
    sleep: (Long) -> Unit = { Thread.sleep(it) },
): PairingSaveCompensationResult {
    val limit = maxAttempts.coerceAtLeast(1)
    var attempts = 0
    while (attempts < limit) {
        attempts += 1
        try {
            revoke(credentials)
            DialerPairingCompensationState.clear()
            return PairingSaveCompensationResult(
                status = PairingSaveCompensationStatus.REVOKED,
                attempts = attempts,
            )
        } catch (error: DialerApiException) {
            if (error.errorCode == "INVALID_DEVICE") {
                DialerPairingCompensationState.clear()
                return PairingSaveCompensationResult(
                    status = PairingSaveCompensationStatus.REVOKED,
                    attempts = attempts,
                )
            }
        } catch (_: Exception) {
            // Bounded retry below; preserve a diagnostic if all attempts fail.
        }
        if (attempts < limit) {
            val delay = retryDelays.getOrElse(attempts - 1) {
                retryDelays.lastOrNull() ?: 100L
            }
            sleep(delay)
        }
    }
    DialerPairingCompensationState.recordPending(
        credentials = credentials,
        attempts = attempts,
    )
    return PairingSaveCompensationResult(
        status = PairingSaveCompensationStatus.REVOKE_PENDING,
        attempts = attempts,
    )
}

internal fun savePairingOrCompensate(
    credentials: DeviceCredentials,
    save: (DeviceCredentials) -> Unit,
    revoke: (DeviceCredentials) -> Unit,
    maxAttempts: Int = 3,
    sleep: (Long) -> Unit = { Thread.sleep(it) },
): DialerPairingFailure? {
    try {
        save(credentials)
        DialerPairingCompensationState.clear()
        return null
    } catch (_: Exception) {
        val compensation = compensatePairingSaveFailure(
            credentials = credentials,
            revoke = revoke,
            maxAttempts = maxAttempts,
            sleep = sleep,
        )
        return when (compensation.status) {
            PairingSaveCompensationStatus.REVOKED ->
                DialerPairingFailure(
                    message = "设备配对已取消，本地安全存储不可用",
                    errorCode = DialErrorPolicy
                        .PAIRING_LOCAL_STORAGE_FAILED,
                    retryable = false,
                )
            PairingSaveCompensationStatus.REVOKE_PENDING ->
                DialerPairingFailure(
                    message = "本地安全存储不可用，服务器设备撤销待重试",
                    errorCode = DialErrorPolicy
                        .PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING,
                    retryable = true,
                )
        }
    }
}

internal fun revokeThenClearPairing(
    credentials: DeviceCredentials?,
    revoke: (DeviceCredentials) -> Unit,
    stopServiceAndWait: () -> Boolean,
    clearLocal: () -> Unit,
    releasePairing: () -> Unit,
): DialerPairingFailure? {
    if (credentials != null) {
        try {
            revoke(credentials)
        } catch (error: Exception) {
            if (!shouldClearPairingAfterRevokeFailure(error)) {
                releasePairing()
                return clearPairingFailureFrom(error)
            }
        }
    }
    if (!stopServiceAndWait()) {
        return DialerPairingFailure(
            message = "外呼后台服务未在时限内停止，设备状态尚未完成清理",
            errorCode =
                DialErrorPolicy.REVOKE_SERVICE_STOP_TIMEOUT,
            retryable = true,
        )
    }
    try {
        clearLocal()
    } catch (error: Exception) {
        return DialerPairingFailure(
            message = "本地设备凭证不可用，无法完成解绑",
            errorCode =
                DialErrorPolicy.REVOKE_LOCAL_STATE_UNAVAILABLE,
            retryable = false,
        )
    }
    releasePairing()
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
    private val updateExecutor = Executors.newSingleThreadExecutor()
    private val updateInstallCoordinator =
        AppUpdateInstallCoordinator()
    private val updateInstaller by lazy {
        AppUpdateInstaller(context)
    }

    @PluginMethod
    fun pair(call: PluginCall) {
        val code = call.getString("code")
            ?.trim()
            ?.uppercase()
            .orEmpty()
        val deviceName = call.getString("deviceName")
            ?.trim()
            ?.takeIf(String::isNotBlank)
            ?: formatDialerDeviceName(
                manufacturer = Build.MANUFACTURER,
                model = Build.MODEL,
                androidRelease = Build.VERSION.RELEASE,
            )
        if (code.isBlank()) {
            call.reject("请填写配对码", "INVALID_INPUT")
            return
        }
        executor.execute {
            val startFailure = pairingStartFailure(
                gate = dialerPairingGate,
                serviceActive = OutboundDialService.isServiceActive(),
            )
            if (startFailure != null) {
                call.reject(
                    startFailure.message,
                    startFailure.errorCode,
                    pairingFailureData(startFailure),
                )
                return@execute
            }
            dialerPairingGate.blockForUnbind()
            val secureStore = DialerSecureStore(context)
            try {
                val result = pairAfterStoragePreflight(
                    storagePreflight = {
                        secureStore.preflight()
                    },
                    pairRequest = {
                        pairWithDeviceIdentity(
                            fingerprintProvider = {
                                DeviceIdentity.fingerprint(context)
                            },
                            pairRequest = { fingerprintHash ->
                                DialerApi(
                                    BuildConfig.LAWLINK_BASE_URL,
                                ).pair(
                                    code = code,
                                    deviceName = deviceName,
                                    appVersion =
                                        BuildConfig.VERSION_NAME,
                                    fingerprintHash = fingerprintHash,
                                )
                            },
                        )
                    },
                )
                val saveFailure = savePairingOrCompensate(
                    credentials = result.credentials,
                    save = secureStore::save,
                    revoke = { credentials ->
                        DialerApi(credentials.serverUrl)
                            .revoke(credentials)
                    },
                )
                if (saveFailure != null) {
                    if (
                        saveFailure.errorCode !=
                        DialErrorPolicy
                            .PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING
                    ) {
                        runCatching {
                            secureStore.clearIfTokenMatches(
                                result.credentials.token,
                            )
                        }
                        dialerPairingGate.releaseAfterUnbind()
                    }
                    call.reject(
                        saveFailure.message,
                        saveFailure.errorCode,
                        pairingFailureData(saveFailure),
                    )
                    return@execute
                }
                runCatching {
                    CallDispatchMarkerStore(context).clear()
                }
                dialerPairingGate.releaseAfterUnbind()
                val payload = JSObject()
                payload.put("deviceId", result.credentials.deviceId)
                payload.put("deviceName", result.deviceName)
                result.accountName?.let {
                    payload.put("accountName", it)
                }
                call.resolve(payload)
            } catch (error: Exception) {
                dialerPairingGate.releaseAfterUnbind()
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
        val loadResult = runCatching {
            DialerSecureStore(context).load()
        }
        val credentials = loadResult.getOrNull()
        val localStateErrorCode =
            loadResult.exceptionOrNull()?.let { error ->
                (error as? DialerSecureStoreException)?.code
                    ?: DialErrorPolicy.LOCAL_STATE_UNAVAILABLE
            }
        val payload = buildDialerStatusData(
            DialerStatusDataInput(
                localStateAvailable = loadResult.isSuccess,
                localStateErrorCode = localStateErrorCode,
                paired = credentials != null,
                accountName = credentials?.accountName,
                serviceRunning = OutboundDialService.isRunning(),
                permissionsGranted = allRequiredPermissionsGranted(),
                callLogGranted = isPermissionGranted(
                    Manifest.permission.READ_CALL_LOG,
                ),
                backgroundDialGranted =
                    hasBackgroundDialPermission(),
                backgroundActivityGranted =
                    backgroundActivityPermissionStatus(),
                pendingDeviceRevocation =
                    DialerPairingCompensationState.snapshot(),
            ),
        )
        val runtime = DialerRuntimeState.snapshot()
        if (runtime.commandId != null) {
            payload.put(
                "activeCall",
                JSObject()
                    .put("commandId", runtime.commandId)
                    .put("clientName", runtime.clientName)
                    .put(
                        "legalRepresentative",
                        runtime.legalRepresentative,
                    )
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
    fun getVersionInfo(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("versionCode", BuildConfig.VERSION_CODE)
                .put("versionName", BuildConfig.VERSION_NAME),
        )
    }

    @PluginMethod
    fun downloadAndInstallUpdate(call: PluginCall) {
        val request = try {
            AppUpdateRequest.fromPayload(
                payload = call.data,
                currentVersionCode = BuildConfig.VERSION_CODE,
            )
        } catch (error: AppUpdateException) {
            rejectUpdate(call, error)
            return
        }
        val runToken = updateInstallCoordinator.start { token ->
            updateInstaller.cancelRun(token)
        }
        if (runToken == null) {
            call.reject(
                "更新包正在下载或校验",
                "UPDATE_BUSY",
                JSObject().put("retryable", true),
            )
            return
        }

        try {
            updateExecutor.execute {
                try {
                    if (
                        updateInstaller
                            .requiresUnknownSourcesPermission()
                    ) {
                        bridge.executeOnMainThread {
                            try {
                                call.resolve(
                                    updateResultData(
                                        updateInstaller
                                            .openUnknownSourcesSettings(),
                                    ),
                                )
                            } catch (error: Exception) {
                                rejectUpdate(
                                    call,
                                    error as? AppUpdateException
                                        ?: AppUpdateException(
                                            "UPDATE_SETTINGS_UNAVAILABLE",
                                            "无法打开未知应用安装设置",
                                            retryable = false,
                                        ),
                                )
                            } finally {
                                updateInstallCoordinator.finish(runToken)
                            }
                        }
                        return@execute
                    }

                var lastPercent = -1
                val prepared = updateInstaller.downloadAndVerify(
                    request = request,
                    runToken = runToken,
                ) { progress ->
                    if (
                        progress.phase == "DOWNLOADING" &&
                        progress.percent == lastPercent
                    ) {
                        return@downloadAndVerify
                    }
                    if (progress.phase == "DOWNLOADING") {
                        lastPercent = progress.percent ?: lastPercent
                    }
                    notifyUpdateProgress(progress)
                }
                bridge.executeOnMainThread {
                    val claimed =
                        updateInstallCoordinator.claimLaunch(runToken) {
                            updateInstaller
                                .isPreparedMetadataCurrent(prepared)
                        }
                    if (!claimed) {
                        updateInstaller.discardPrepared(prepared)
                        if (updateInstallCoordinator.isActive(runToken)) {
                            updateInstallCoordinator.finish(runToken)
                            rejectUpdate(
                                call,
                                AppUpdateException(
                                    "UPDATE_FILE_MISSING",
                                    "更新包已失效，请重新下载",
                                    retryable = true,
                                ),
                            )
                        }
                        return@executeOnMainThread
                    }
                    try {
                        notifyUpdateProgress(
                            AppUpdateProgress("OPENING_INSTALLER"),
                        )
                        call.resolve(
                            updateResultData(
                                updateInstaller.launchInstaller(
                                    prepared,
                                ) {
                                    updateInstallCoordinator
                                        .isActive(runToken)
                                },
                            ),
                        )
                    } catch (error: Exception) {
                        rejectUpdate(
                            call,
                            error as? AppUpdateException
                                ?: AppUpdateException(
                                    "UPDATE_INSTALLER_UNAVAILABLE",
                                    "无法打开系统安装器",
                                    retryable = false,
                                ),
                        )
                    } finally {
                        updateInstallCoordinator.finish(runToken)
                    }
                }
                } catch (error: Exception) {
                    updateInstallCoordinator.finish(runToken)
                    rejectUpdate(
                        call,
                        error as? AppUpdateException
                            ?: AppUpdateException(
                                "UPDATE_NETWORK",
                                "App 更新失败",
                                retryable = true,
                            ),
                    )
                }
            }
        } catch (error: Exception) {
            updateInstallCoordinator.finish(runToken)
            rejectUpdate(
                call,
                AppUpdateException(
                    "UPDATE_CANCELLED",
                    "更新任务未能启动，请稍后重试",
                    retryable = true,
                ),
            )
        }
    }

    @PluginMethod
    fun sessionStatus(call: PluginCall) {
        runSessionRequest(
            call = call,
            fallbackCode = "SESSION_STATUS_FAILED",
            fallbackMessage = "读取外呼会话失败",
        ) { credentials ->
            dialSessionStatusData(
                DialerApi(credentials.serverUrl)
                    .sessionStatus(credentials),
            )
        }
    }

    @PluginMethod
    fun pauseSession(call: PluginCall) {
        runSessionRequest(
            call = call,
            fallbackCode = "SESSION_CONTROL_FAILED",
            fallbackMessage = "暂停外呼会话失败",
        ) { credentials ->
            dialSessionResponseData(
                DialerApi(credentials.serverUrl)
                    .pauseSession(credentials),
            )
        }
    }

    @PluginMethod
    fun resumeSession(call: PluginCall) {
        runSessionRequest(
            call = call,
            fallbackCode = "SESSION_CONTROL_FAILED",
            fallbackMessage = "继续外呼会话失败",
        ) { credentials ->
            dialSessionResponseData(
                DialerApi(credentials.serverUrl)
                    .resumeSession(credentials),
            )
        }
    }

    @PluginMethod
    fun retryPendingRevocation(call: PluginCall) {
        executor.execute {
            val secureStore = DialerSecureStore(context)
            val result = retryPendingDeviceRevocation(
                gate = dialerPairingGate,
                revoke = { credentials ->
                    DialerApi(credentials.serverUrl)
                        .revoke(credentials)
                },
                clearIfTokenMatches = {
                    secureStore.clearIfTokenMatches(it)
                },
            )
            when (result.status) {
                PendingRevocationRetryStatus.RESOLVED -> {
                    runCatching {
                        CallDispatchMarkerStore(context).clear()
                    }
                    call.resolve(JSObject().put("resolved", true))
                }
                PendingRevocationRetryStatus.PENDING -> {
                    val failure = DialerPairingFailure(
                        message =
                            "服务器设备撤销仍未完成，请检查网络后重试",
                        errorCode = DialErrorPolicy
                            .PENDING_DEVICE_REVOCATION,
                        retryable = result.retryable,
                    )
                    val data = pairingFailureData(failure)
                    result.localErrorCode?.let {
                        data.put("localErrorCode", it)
                    }
                    call.reject(
                        failure.message,
                        failure.errorCode,
                        data,
                    )
                }
                PendingRevocationRetryStatus.NO_PENDING -> {
                    call.reject(
                        "当前没有待处理的设备撤销",
                        DialErrorPolicy
                            .NO_PENDING_DEVICE_REVOCATION,
                    )
                }
            }
        }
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
        if (dialerPairingGate.isBlocked()) {
            call.reject(
                "设备解绑尚未完成，暂不能启动外呼服务",
                DialErrorPolicy
                    .PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED,
            )
            return
        }
        val credentials = try {
            DialerSecureStore(context).load()
        } catch (_: Exception) {
            call.reject(
                "本地设备凭证不可用，请稍后重试",
                DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
            )
            return
        }
        if (credentials == null) {
            call.reject("请先完成设备配对", "NOT_PAIRED")
            return
        }
        if (!phonePermissionsGranted()) {
            call.reject(
                "请先授予电话和通话状态权限",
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
        val notificationFailure =
            OutgoingCallNotifications.preflight(context)
        if (notificationFailure != null) {
            call.reject(
                notificationFailure.message,
                notificationFailure.errorCode,
                pairingFailureData(
                    DialerPairingFailure(
                        message = notificationFailure.message,
                        errorCode = notificationFailure.errorCode,
                        retryable = false,
                    ),
                ),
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
            val pendingFailure = pendingClearPairingFailure()
            if (pendingFailure != null) {
                dialerPairingGate.blockForUnbind()
                call.reject(
                    pendingFailure.message,
                    pendingFailure.errorCode,
                    pairingFailureData(pendingFailure),
                )
                return@execute
            }
            dialerPairingGate.blockForUnbind()
            val secureStore = DialerSecureStore(context)
            val credentials = try {
                secureStore.load()
            } catch (_: Exception) {
                call.reject(
                    "本地设备凭证不可用，无法完成解绑",
                    DialErrorPolicy
                        .REVOKE_LOCAL_STATE_UNAVAILABLE,
                )
                return@execute
            }
            val failure = try {
                revokeThenClearPairing(
                    credentials = credentials,
                    revoke = { credentials ->
                        DialerApi(credentials.serverUrl)
                            .revoke(credentials)
                    },
                    stopServiceAndWait = {
                        runCatching {
                            context.stopService(
                                Intent(
                                    context,
                                    OutboundDialService::class.java,
                                ),
                            )
                            awaitServiceStopped {
                                OutboundDialService.isServiceActive()
                            }
                        }.getOrDefault(false)
                    },
                    clearLocal = {
                        secureStore.clear()
                        runCatching {
                            CallDispatchMarkerStore(context).clear()
                        }
                    },
                    releasePairing = {
                        dialerPairingGate.releaseAfterUnbind()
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

    private fun phonePermissionsGranted(): Boolean {
        return listOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_PHONE_STATE,
        ).all(::isPermissionGranted)
    }

    private fun runSessionRequest(
        call: PluginCall,
        fallbackCode: String,
        fallbackMessage: String,
        request: (DeviceCredentials) -> JSObject,
    ) {
        executor.execute {
            val credentials = try {
                DialerSecureStore(context).load()
            } catch (error: Exception) {
                val failure = sessionFailureFrom(
                    error = error,
                    fallbackCode = fallbackCode,
                    fallbackMessage = "本地设备凭证不可用",
                )
                call.reject(
                    failure.message,
                    failure.errorCode,
                    sessionFailureData(failure),
                )
                return@execute
            }
            if (credentials == null) {
                call.reject(
                    "请先完成设备配对",
                    "NOT_PAIRED",
                    sessionFailureData(
                        DialerPairingFailure(
                            message = "请先完成设备配对",
                            errorCode = "NOT_PAIRED",
                            retryable = false,
                        ),
                    ),
                )
                return@execute
            }
            try {
                call.resolve(request(credentials))
            } catch (error: Exception) {
                val failure = sessionFailureFrom(
                    error = error,
                    fallbackCode = fallbackCode,
                    fallbackMessage = fallbackMessage,
                )
                call.reject(
                    failure.message,
                    failure.errorCode,
                    sessionFailureData(failure),
                )
            }
        }
    }

    private fun isPermissionGranted(permission: String): Boolean {
        return ContextCompat.checkSelfPermission(context, permission) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun notifyUpdateProgress(progress: AppUpdateProgress) {
        val payload = JSObject()
            .put("phase", progress.phase)
        if (progress.percent == null) {
            payload.put("percent", JSONObject.NULL)
        } else {
            payload.put("percent", progress.percent)
        }
        bridge.executeOnMainThread {
            notifyListeners("updateProgress", payload)
        }
    }

    private fun updateResultData(
        result: AppUpdateLaunchResult,
    ): JSObject {
        return JSObject()
            .put("installerOpened", result.installerOpened)
            .put("openedSettings", result.openedSettings)
            .put(
                "userConfirmationRequired",
                result.userConfirmationRequired,
            )
    }

    private fun rejectUpdate(
        call: PluginCall,
        error: AppUpdateException,
    ) {
        call.reject(
            error.message,
            error.code,
            JSObject()
                .put("retryable", error.retryable)
                .put("errorCode", error.code),
        )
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
        updateInstallCoordinator.cancelActive()
        updateInstaller.cleanupTemporaryFile()
        updateExecutor.shutdownNow()
        super.handleOnDestroy()
    }
}
