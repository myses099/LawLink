package cn.hlhlawyer.lawlink.dialer

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.provider.CallLog
import android.provider.Settings
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

@Suppress("DEPRECATION")
class OutboundDialService : Service() {
    private val running = AtomicBoolean(false)
    private val executor = Executors.newSingleThreadExecutor()
    private val heartbeatExecutor: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor()
    private val heartbeatLock = Any()
    private val activeCommandId = AtomicReference<String?>(null)
    private val startupDispatchMarker =
        AtomicReference<CallDispatchMarker?>(null)
    private var callHeartbeatFuture: ScheduledFuture<*>? = null
    private lateinit var secureStore: DialerSecureStore
    private lateinit var dispatchMarkerStore: CallDispatchMarkerStore
    private lateinit var telephonyManager: TelephonyManager

    override fun onCreate() {
        super.onCreate()
        serviceActive.set(true)
        secureStore = DialerSecureStore(this)
        dispatchMarkerStore = CallDispatchMarkerStore(this)
        startupDispatchMarker.set(dispatchMarkerStore.load())
        telephonyManager =
            getSystemService(TELEPHONY_SERVICE) as TelephonyManager
        OutgoingCallNotifications.ensureChannels(this)
        startForegroundSafely(buildNotification("外呼服务正在启动"))
    }

    override fun onStartCommand(
        intent: Intent?,
        flags: Int,
        startId: Int,
    ): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                running.set(false)
                serviceRunning.set(false)
                stopSelf()
            }
            ACTION_START -> {
                if (running.compareAndSet(false, true)) {
                    serviceRunning.set(true)
                    updateNotification("等待电脑端下发外呼")
                    executor.execute(::pollLoop)
                } else {
                    updateNotification("外呼服务运行中")
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        running.set(false)
        serviceRunning.set(false)
        executor.shutdownNow()
        stopCallHeartbeat()
        heartbeatExecutor.shutdownNow()
        stopForeground(true)
        serviceActive.set(false)
        super.onDestroy()
    }

    private fun pollLoop() {
        var backoffMillis = 2_000L
        var lastHeartbeatAt = 0L
        try {
            while (running.get()) {
                val credentials = try {
                    secureStore.load()
                } catch (_: Exception) {
                    updateNotification(
                        "本地设备凭证不可用，外呼服务已停止",
                    )
                    break
                }
                if (credentials == null) {
                    updateNotification("设备尚未配对")
                    break
                }
                try {
                    val api = DialerApi(credentials.serverUrl)
                    val now = System.currentTimeMillis()
                    if (now - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
                        api.heartbeat(
                            credentials,
                            BuildConfig.VERSION_NAME,
                            activeCommandId.get(),
                        )
                        lastHeartbeatAt = now
                    }
                    updateNotification("等待电脑端下发外呼")
                    val command = api.nextCommand(credentials)
                    if (command == null) {
                        dispatchMarkerStore.clear()
                        startupDispatchMarker.set(null)
                        backoffMillis = 2_000L
                        sleepInterruptibly(2_000L)
                        continue
                    }
                    backoffMillis = 2_000L
                    processCommand(api, credentials, command)
                } catch (_: PermissionLostException) {
                    updateNotification("外呼权限已关闭，服务已停止")
                    break
                } catch (_: ServiceStoppedException) {
                    break
                } catch (error: DialerApiException) {
                    when (
                        handleAuthenticationFailure(
                            error,
                            credentials,
                        )
                    ) {
                        AuthenticationFailureOutcome
                            .IGNORE_STALE_REQUEST -> continue
                        AuthenticationFailureOutcome
                            .NOT_AUTHENTICATION -> Unit
                        else -> break
                    }
                    if (!DialErrorPolicy.isRetryable(error)) {
                        updateNotification(
                            "外呼指令状态异常，服务已停止",
                        )
                        break
                    }
                    updateNotification("网络异常，稍后自动重试")
                    sleepInterruptibly(
                        DialErrorPolicy.retryDelayMillis(
                            error,
                            backoffMillis,
                        ),
                    )
                    backoffMillis = (backoffMillis * 2).coerceAtMost(
                        60_000L,
                    )
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                } catch (_: Exception) {
                    updateNotification(
                        "外呼服务内部错误，已停止",
                    )
                    break
                }
            }
        } finally {
            running.set(false)
            serviceRunning.set(false)
            stopForeground(true)
            stopSelf()
        }
    }

    private fun processCommand(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
    ) {
        DialerRuntimeState.begin(command)
        val loadedDispatchMarker =
            startupDispatchMarker.getAndSet(null)
                ?: dispatchMarkerStore.load()
        val commandDispatchMarker = loadedDispatchMarker?.takeIf {
            it.commandId == command.id
        }
        if (
            loadedDispatchMarker != null &&
            commandDispatchMarker == null
        ) {
            dispatchMarkerStore.clear()
        }
        val normalizedPhone =
            CallLogMatcher.normalizeNumber(command.phone)
        val recoveryDecision = commandDispatchMarker?.let {
            dispatchMarkerStore.restartDecision(
                marker = it,
                commandId = command.id,
                phone = normalizedPhone,
            )
        } ?: CallDispatchRecoveryDecision.IGNORE
        if (
            recoveryDecision ==
            CallDispatchRecoveryDecision.UNCERTAIN
        ) {
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = CallSetupFailure(
                    errorCode =
                        CallSetupErrorCodes
                            .CALL_DISPATCH_UNCERTAIN,
                    message =
                        "上次电话派发结果不确定，已暂停自动外呼",
                ),
            )
            return
        }
        if (
            command.status != "PENDING" &&
            commandDispatchMarker != null &&
            recoveryDecision ==
            CallDispatchRecoveryDecision.IGNORE
        ) {
            dispatchMarkerStore.clear()
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = CallSetupFailure(
                    errorCode =
                        CallSetupErrorCodes.CALL_STATE_UNAVAILABLE,
                    message =
                        "派发凭据与当前指令不匹配，已暂停自动外呼",
                ),
            )
            return
        }
        val matchedDispatchMarker =
            commandDispatchMarker?.takeIf {
                recoveryDecision ==
                    CallDispatchRecoveryDecision.RESUME
            }
        updateNotification("正在执行外呼任务")
        activeCommandId.set(command.id)
        startCallHeartbeat(api, credentials)
        try {
            when (command.status) {
                "PENDING" -> startNewCall(api, credentials, command)
                "RECEIVED" -> {
                    ensurePhonePermissions()
                    if (command.dialingAt == null) {
                        val marker = matchedDispatchMarker
                        if (marker != null) {
                            resumeDispatchedCommand(
                                api = api,
                                credentials = credentials,
                                command = command,
                                marker = marker,
                            )
                        } else {
                            dispatchMarkerStore.clear()
                            completeWithRetry(
                                api = api,
                                credentials = credentials,
                                commandId = command.id,
                                technicalResult = "FAILED",
                                startedAt = null,
                                endedAt = isoNow(),
                                durationSeconds = 0,
                                failureCode = "CALL_NOT_STARTED",
                            )
                        }
                    } else {
                        recoverExistingCall(
                            api,
                            credentials,
                            command,
                            parseIso(command.dialingAt),
                            matchedDispatchMarker,
                        )
                    }
                }
                "DIALING", "CALL_ENDED" -> {
                    ensurePhonePermissions()
                    recoverExistingCall(
                        api,
                        credentials,
                        command,
                        parseIso(command.dialingAt),
                        matchedDispatchMarker,
                    )
                }
                else -> return
            }
        } catch (error: Exception) {
            DialerRuntimeState.failed(
                command.id,
                error.message ?: "外呼执行失败",
            )
            throw error
        } finally {
            stopCallHeartbeat()
            activeCommandId.compareAndSet(command.id, null)
            CallLaunchCoordinator.clear(command.id)
            cancelOutgoingCallNotification()
        }
    }

    private fun startNewCall(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
    ) {
        val normalizedPhone = CallLogMatcher.normalizeNumber(command.phone)
        api.acknowledge(credentials, command.id)
        if (!CHINA_MOBILE_PATTERN.matches(normalizedPhone)) {
            completeWithRetry(
                api = api,
                credentials = credentials,
                commandId = command.id,
                technicalResult = "FAILED",
                startedAt = null,
                endedAt = isoNow(),
                durationSeconds = 0,
                failureCode = "INVALID_PHONE",
            )
            return
        }

        val permissionFailure = callPermissionFailure()
        if (permissionFailure != null) {
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = permissionFailure,
            )
            return
        }
        val initialState = currentCallLineState()
        val initialDecision =
            CallStartPolicy.evaluateInitial(initialState)
        if (initialDecision is CallStartDecision.Failed) {
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = initialDecision.failure,
                durationSeconds = initialDecision.durationSeconds,
            )
            return
        }
        val environmentFailure = callEnvironmentPreflight()
        if (environmentFailure != null) {
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = environmentFailure,
            )
            return
        }
        val phoneAccountHandle = defaultOutgoingPhoneAccount()
        val accountFailure = DefaultCallAccountPolicy.failure(
            hasDefaultOutgoingAccount = phoneAccountHandle != null,
        )
        if (accountFailure != null || phoneAccountHandle == null) {
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = accountFailure
                    ?: CallSetupFailure(
                        errorCode = CallSetupErrorCodes
                            .DEFAULT_CALL_ACCOUNT_REQUIRED,
                        message =
                            "未设置默认拨号卡，请先在系统电话中设置默认 SIM",
                    ),
            )
            return
        }

        DialerRuntimeState.update(
            commandId = command.id,
            phase = "CALLING",
            message = "等待系统电话派发确认",
        )
        dispatchMarkerStore.clear()
        val launch = CallLaunchCoordinator.prepare(
            commandId = command.id,
            phone = normalizedPhone,
            phoneAccountHandle = phoneAccountHandle,
        )
        val notificationFailure =
            postOutgoingCallNotification(command)
        if (notificationFailure != null) {
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = notificationFailure,
            )
            return
        }

        awaitDispatchConfirmation(
            api = api,
            credentials = credentials,
            command = command,
            normalizedPhone = normalizedPhone,
            launchToken = launch.token,
        )
    }

    private fun awaitDispatchConfirmation(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        normalizedPhone: String,
        launchToken: String,
    ) {
        val waitStartedAtElapsed = SystemClock.elapsedRealtime()
        var committedUncertainStartedAtElapsed: Long? = null
        while (running.get()) {
            val launchFailure =
                CallLaunchCoordinator.consumeFailure(command.id)
            if (launchFailure != null) {
                failBeforeCallStarts(
                    api = api,
                    credentials = credentials,
                    command = command,
                    failure = launchFailure,
                )
                return
            }

            val signalled =
                CallLaunchCoordinator.consumeDispatched(command.id)
            val persisted = dispatchMarkerStore.load()
            var marker = persisted?.takeIf {
                it.commandId == command.id
            } ?: signalled?.takeIf {
                it.commandId == command.id
            }
            if (marker == null) {
                val lineState = currentCallLineState()
                if (
                    CallDispatchWaitPolicy.shouldRecheckMarker(
                        lineState,
                    )
                ) {
                    marker = dispatchMarkerStore.load()
                        ?.takeIf { it.commandId == command.id }
                }
                if (marker == null) {
                    val lineFailure =
                        CallDispatchFencePolicy.evaluate(lineState)
                    if (lineFailure != null) {
                        if (
                            !CallLaunchCoordinator
                                .abortBeforeAction(
                                    command.id,
                                    launchToken,
                                )
                        ) {
                            sleepInterruptibly(250L)
                            continue
                        }
                        val pendingFailure =
                            CallLaunchCoordinator
                                .consumeFailure(command.id)
                                ?: lineFailure
                        failBeforeCallStarts(
                            api = api,
                            credentials = credentials,
                            command = command,
                            failure = pendingFailure,
                        )
                        return
                    }
                }
            }
            val nowElapsed = SystemClock.elapsedRealtime()
            if (marker != null) {
                if (
                    !dispatchMarkerStore.isTakeoverCandidate(
                        marker = marker,
                        commandId = command.id,
                        phone = normalizedPhone,
                    )
                ) {
                    dispatchMarkerStore.clear()
                    failBeforeCallStarts(
                        api = api,
                        credentials = credentials,
                        command = command,
                        failure = CallSetupFailure(
                            errorCode = CallSetupErrorCodes
                                .CALL_STATE_UNAVAILABLE,
                            message =
                                "派发凭据与当前指令不匹配，已暂停自动外呼",
                        ),
                    )
                    return
                }
                cancelOutgoingCallNotification()
                reportProgressWithRetry(
                    api = api,
                    credentials = credentials,
                    commandId = command.id,
                    event = "DIALING",
                )
                DialerRuntimeState.update(
                    commandId = command.id,
                    phase = "CALLING",
                    message =
                        "系统电话正在派发，正在确认接管",
                    startedAtMillis = marker.createdAtMillis,
                )
                monitorCallAndComplete(
                    api = api,
                    credentials = credentials,
                    command = command,
                    startedAtMillis = marker.createdAtMillis,
                    dispatchMarker = marker,
                    failWhenDialerDoesNotOpen = true,
                )
                dispatchMarkerStore.clear()
                return
            }
            val uncertainStartedAt =
                committedUncertainStartedAtElapsed
            if (uncertainStartedAt != null) {
                if (
                    nowElapsed - uncertainStartedAt >=
                    COMMITTED_UNCERTAIN_WAIT_MILLIS
                ) {
                    if (
                        CallLaunchCoordinator
                            .abortBeforeAction(
                                command.id,
                                launchToken,
                            )
                    ) {
                        val pendingFailure =
                            CallLaunchCoordinator
                                .consumeFailure(command.id)
                                ?: CallSetupFailure(
                                    errorCode =
                                        CallSetupErrorCodes
                                            .CALL_DISPATCH_UNCERTAIN,
                                    message =
                                        "电话派发状态不确定，已暂停防止连拨",
                                )
                        failBeforeCallStarts(
                            api = api,
                            credentials = credentials,
                            command = command,
                            failure = pendingFailure,
                        )
                    } else {
                        DialerRuntimeState.failed(
                            command.id,
                            "电话可能正在由系统电话派发，外呼服务已停止",
                        )
                        updateNotification(
                            "电话派发状态未知，外呼服务已停止",
                        )
                        running.set(false)
                        serviceRunning.set(false)
                        stopSelf()
                    }
                    return
                }
                sleepInterruptibly(250L)
                continue
            }
            val waitedMillis =
                nowElapsed - waitStartedAtElapsed
            if (
                waitedMillis >=
                CallDispatchFencePolicy.DISPATCH_CONFIRM_TIMEOUT_MILLIS
            ) {
                when (
                    CallLaunchCoordinator.invalidateIfUncommitted(
                        command.id,
                        launchToken,
                    )
                ) {
                    CallLaunchInvalidation.INVALIDATED -> {
                        val pendingFailure =
                            CallLaunchCoordinator
                                .consumeFailure(command.id)
                                ?: CallSetupFailure(
                                    errorCode =
                                        CallSetupErrorCodes
                                            .SYSTEM_DIALER_NOT_OPENED,
                                    message =
                                        "未确认启动，已暂停防止连拨",
                                )
                        failBeforeCallStarts(
                            api = api,
                            credentials = credentials,
                            command = command,
                            failure = pendingFailure,
                        )
                        return
                    }
                    CallLaunchInvalidation.COMMITTED,
                    CallLaunchInvalidation.ACTION_STARTING -> {
                        committedUncertainStartedAtElapsed =
                            nowElapsed
                    }
                    CallLaunchInvalidation.STALE -> return
                }
            }
            sleepInterruptibly(250L)
        }
    }

    private fun resumeDispatchedCommand(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        marker: CallDispatchMarker,
    ) {
        cancelOutgoingCallNotification()
        if (
            command.status == "RECEIVED" ||
            command.status == "DIALING"
        ) {
            reportProgressWithRetry(
                api = api,
                credentials = credentials,
                commandId = command.id,
                event = "DIALING",
            )
        }
        DialerRuntimeState.update(
            commandId = command.id,
            phase = "CALLING",
            message = "已恢复系统电话派发监控",
            startedAtMillis = marker.createdAtMillis,
        )
        monitorCallAndComplete(
            api = api,
            credentials = credentials,
            command = command,
            startedAtMillis = marker.createdAtMillis,
            dispatchMarker = marker,
            failWhenDialerDoesNotOpen = true,
        )
        dispatchMarkerStore.clear()
    }

    private fun recoverExistingCall(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        dialingAtMillis: Long?,
        dispatchMarker: CallDispatchMarker?,
    ) {
        val startedAtMillis = dispatchMarker?.createdAtMillis
            ?: dialingAtMillis
            ?: System.currentTimeMillis()
        monitorCallAndComplete(
            api = api,
            credentials = credentials,
            command = command,
            startedAtMillis = startedAtMillis,
            dispatchMarker = dispatchMarker,
            failWhenDialerDoesNotOpen = dispatchMarker != null,
        )
        dispatchMarkerStore.clear()
    }

    private fun monitorCallAndComplete(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        startedAtMillis: Long,
        dispatchMarker: CallDispatchMarker?,
        failWhenDialerDoesNotOpen: Boolean,
    ) {
        var observedActive = false
        val waitStartedAtElapsed = SystemClock.elapsedRealtime()
        while (running.get()) {
            val launchFailure =
                CallLaunchCoordinator.consumeFailure(command.id)
            if (launchFailure != null) {
                failBeforeCallStarts(
                    api = api,
                    credentials = credentials,
                    command = command,
                    failure = launchFailure,
                )
                return
            }
            val nowElapsed = SystemClock.elapsedRealtime()
            val decision = CallStartPolicy.evaluateAfterLaunch(
                state = currentCallLineState(),
                elapsedMillis =
                    CallDispatchWaitPolicy
                        .elapsedMillisForDecision(
                            marker = dispatchMarker,
                            nowMillis =
                                System.currentTimeMillis(),
                            waitStartedAtElapsedMillis =
                                waitStartedAtElapsed,
                            nowElapsedMillis = nowElapsed,
                        ),
            )
            when (decision) {
                CallStartDecision.Active -> {
                    observedActive = true
                    cancelOutgoingCallNotification()
                    DialerRuntimeState.update(
                        commandId = command.id,
                        phase = "IN_CALL",
                        message = "电话已接管，正在等待挂断",
                        startedAtMillis = startedAtMillis,
                    )
                    updateNotification("电话已接管，正在等待挂断")
                    break
                }
                is CallStartDecision.Failed -> {
                    if (
                        dispatchMarker != null &&
                        decision.failure.errorCode ==
                        CallSetupErrorCodes
                            .SYSTEM_DIALER_NOT_OPENED
                    ) {
                        resolveDispatchedIdleTimeout(
                            api = api,
                            credentials = credentials,
                            command = command,
                            marker = dispatchMarker,
                        )
                        return
                    }
                    if (
                        failWhenDialerDoesNotOpen ||
                        decision.failure.errorCode !=
                        CallSetupErrorCodes.SYSTEM_DIALER_NOT_OPENED
                    ) {
                        failBeforeCallStarts(
                            api = api,
                            credentials = credentials,
                            command = command,
                            failure = decision.failure,
                            durationSeconds =
                                decision.durationSeconds,
                        )
                        return
                    }
                    break
                }
                CallStartDecision.Wait -> Unit
            }
            sleepInterruptibly(500L)
        }

        if (CallMonitorPolicy.shouldWaitForIdle(observedActive)) {
            while (running.get()) {
                ensurePhonePermissions()
                val hangupDecision =
                    CallStartPolicy.evaluateHangupWait(
                        currentCallLineState(),
                    )
                when (hangupDecision) {
                    CallHangupDecision.Ended -> break
                    CallHangupDecision.Waiting -> Unit
                    is CallHangupDecision.Failed -> {
                        failBeforeCallStarts(
                            api = api,
                            credentials = credentials,
                            command = command,
                            failure = hangupDecision.failure,
                        )
                        return
                    }
                }
                sleepInterruptibly(500L)
            }
        }

        val endedAtMillis = System.currentTimeMillis()
        DialerRuntimeState.update(
            commandId = command.id,
            phase = "FINISHING",
            message = "通话已结束，正在读取结果",
            startedAtMillis = startedAtMillis,
            endedAtMillis = endedAtMillis,
        )
        updateNotification("通话已结束，正在读取结果")
        val elapsedSeconds = CallTiming.elapsedSeconds(
            startedAtMillis,
            endedAtMillis,
        )
        reportProgressWithRetry(
            api = api,
            credentials = credentials,
            commandId = command.id,
            event = "CALL_ENDED",
            durationSeconds = elapsedSeconds.toInt(),
            endedAt = iso(endedAtMillis),
        )
        sleepInterruptibly(2_000L)
        val match = waitForCallLogMatch(
            expectedNumber = command.phone,
            dialStartedAtMillis = startedAtMillis,
            callEndedAtMillis = endedAtMillis,
        )
        val technicalResult = CallLogMatcher.resolveTechnicalResult(
            match = match,
        )
        completeWithRetry(
            api = api,
            credentials = credentials,
            commandId = command.id,
            technicalResult = technicalResult,
            startedAt = iso(startedAtMillis),
            endedAt = iso(endedAtMillis),
            durationSeconds = (
                match.record?.durationSeconds ?: elapsedSeconds
                ).toInt(),
            failureCode = if (
                technicalResult == "FAILED"
            ) {
                "DIAL_FAILED"
            } else if (technicalResult == "UNKNOWN") {
                "CALL_LOG_${match.reason}"
            } else {
                null
            },
        )
        DialerRuntimeState.completed(
            commandId = command.id,
            technicalResult = technicalResult,
            message = when (technicalResult) {
                "CONNECTED" -> "已接通"
                "SHORT_CALL" -> "10 秒内挂断"
                "NO_ANSWER" -> "未接通"
                "FAILED" -> "拨号失败"
                else -> "通话结果待确认"
            },
            endedAtMillis = endedAtMillis,
        )
        updateNotification(
            when (technicalResult) {
                "CONNECTED" -> "已接通"
                "SHORT_CALL" -> "10 秒内挂断"
                "NO_ANSWER" -> "未接通"
                "FAILED" -> "拨号失败"
                else -> "通话结果待确认"
            },
        )
    }

    private fun resolveDispatchedIdleTimeout(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        marker: CallDispatchMarker,
    ) {
        val normalizedPhone =
            CallLogMatcher.normalizeNumber(command.phone)
        val latestMarker = dispatchMarkerStore.load()
            ?.takeIf { it.commandId == command.id }
            ?: marker
        if (
            !dispatchMarkerStore.isTakeoverCandidate(
                marker = latestMarker,
                commandId = command.id,
                phone = normalizedPhone,
            )
        ) {
            failBeforeCallStarts(
                api = api,
                credentials = credentials,
                command = command,
                failure = CallSetupFailure(
                    errorCode =
                        CallSetupErrorCodes.CALL_STATE_UNAVAILABLE,
                    message =
                        "派发凭据不可用，已暂停自动外呼",
                ),
            )
            return
        }

        val nowMillis = System.currentTimeMillis()
        val readResult = readCallLogResult(
            dialStartedAtMillis = latestMarker.createdAtMillis,
            callEndedAtMillis = nowMillis,
        )
        when (
            CallDispatchEvidencePolicy.evaluate(
                result = readResult,
                expectedNumber = normalizedPhone,
            )
        ) {
            CallDispatchIdleEvidence.UNAVAILABLE -> {
                failBeforeCallStarts(
                    api = api,
                    credentials = credentials,
                    command = command,
                    failure = CallSetupFailure(
                        errorCode =
                            CallSetupErrorCodes
                                .CALL_STATE_UNAVAILABLE,
                        message =
                            "无法读取通话记录，已暂停自动外呼",
                    ),
                )
                return
            }
            CallDispatchIdleEvidence.NO_RECORD -> {
                val failureCode =
                    if (
                        latestMarker.stage ==
                        CallDispatchStage.DISPATCHING
                    ) {
                        CallSetupErrorCodes
                            .CALL_DISPATCH_UNCERTAIN
                    } else {
                        CallSetupErrorCodes
                            .SYSTEM_DIALER_NOT_OPENED
                    }
                failBeforeCallStarts(
                    api = api,
                    credentials = credentials,
                    command = command,
                    failure = CallSetupFailure(
                        errorCode = failureCode,
                        message = if (
                            failureCode ==
                            CallSetupErrorCodes
                                .CALL_DISPATCH_UNCERTAIN
                        ) {
                            "电话派发结果不确定，已暂停防止连拨"
                        } else {
                            "未确认启动，已暂停防止连拨"
                        },
                    ),
                )
                return
            }
            CallDispatchIdleEvidence.RECORDED -> {
                val records =
                    (readResult as CallLogReadResult.Success)
                        .records
                completeDispatchedFromCallLog(
                    api = api,
                    credentials = credentials,
                    command = command,
                    marker = latestMarker,
                    records = records,
                    nowMillis = nowMillis,
                )
            }
        }
    }

    private fun completeDispatchedFromCallLog(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        marker: CallDispatchMarker,
        records: List<RecordedCall>,
        nowMillis: Long,
    ) {
        val normalizedPhone =
            CallLogMatcher.normalizeNumber(command.phone)
        val matchingRecords = records.filter {
            it.type == CallLogMatcher.OUTGOING_CALL_TYPE &&
                CallLogMatcher.normalizeNumber(it.number) ==
                normalizedPhone
        }
        val expectedSubscriptionId =
            defaultVoiceSubscriptionId()
        val match = CallLogMatcher.match(
            expectedNumber = command.phone,
            dialStartedAtMillis = marker.createdAtMillis,
            callEndedAtMillis = nowMillis,
            records = records,
            expectedSubscriptionId = expectedSubscriptionId,
        )
        val latestRecordEnd = matchingRecords.maxOfOrNull {
            it.timestampMillis + it.durationSeconds * 1_000L
        } ?: nowMillis
        val endedAtMillis = maxOf(nowMillis, latestRecordEnd)
        val elapsedSeconds = CallTiming.elapsedSeconds(
            marker.createdAtMillis,
            endedAtMillis,
        )
        val durationSeconds =
            match.record?.durationSeconds
                ?: matchingRecords.maxOfOrNull {
                    it.durationSeconds
                }
                ?: elapsedSeconds
        cancelOutgoingCallNotification()
        reportProgressWithRetry(
            api = api,
            credentials = credentials,
            commandId = command.id,
            event = "CALL_ENDED",
            durationSeconds = elapsedSeconds.toInt(),
            endedAt = iso(endedAtMillis),
        )
        completeWithRetry(
            api = api,
            credentials = credentials,
            commandId = command.id,
            technicalResult = "UNKNOWN",
            startedAt = iso(marker.createdAtMillis),
            endedAt = iso(endedAtMillis),
            durationSeconds = durationSeconds.toInt(),
            failureCode = "CALL_LOG_DISPATCH_TIMEOUT",
        )
        DialerRuntimeState.completed(
            commandId = command.id,
            technicalResult = "UNKNOWN",
            message = "系统电话曾拨出，结果待确认",
            endedAtMillis = endedAtMillis,
        )
        updateNotification("系统电话曾拨出，结果待确认")
        dispatchMarkerStore.clear()
    }

    private fun failBeforeCallStarts(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        failure: CallSetupFailure,
        durationSeconds: Int = 0,
    ) {
        CallLaunchCoordinator.clear(command.id)
        cancelOutgoingCallNotification()
        completeWithRetry(
            api = api,
            credentials = credentials,
            commandId = command.id,
            technicalResult = "FAILED",
            startedAt = null,
            endedAt = isoNow(),
            durationSeconds = durationSeconds,
            failureCode = failure.errorCode,
        )
        dispatchMarkerStore.clear()
        DialerRuntimeState.failed(
            command.id,
            failure.message,
        )
        updateNotification(failure.message)
        if (
            CallSetupFailurePolicy.isFencingFailure(
                failure.errorCode,
            )
        ) {
            stopAfterCallSetupFailure()
        }
    }

    private fun callPermissionFailure(): CallSetupFailure? {
        val granted = listOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_PHONE_STATE,
        ).all { permission ->
            ContextCompat.checkSelfPermission(this, permission) ==
                PackageManager.PERMISSION_GRANTED
        }
        if (!granted) {
            return CallSetupFailure(
                errorCode =
                    CallSetupErrorCodes.CALL_PERMISSION_REQUIRED,
                message = "缺少电话权限，请允许电话和通话状态权限",
            )
        }
        return null
    }

    private fun callEnvironmentPreflight(): CallSetupFailure? {
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            !Settings.canDrawOverlays(this)
        ) {
            return CallSetupFailure(
                errorCode = CallSetupErrorCodes
                    .BACKGROUND_ACTIVITY_PERMISSION_REQUIRED,
                message =
                    "请开启悬浮窗权限，允许 App 从后台拉起系统电话",
            )
        }
        if (backgroundActivityPermissionStatus(this) == false) {
            return CallSetupFailure(
                errorCode = CallSetupErrorCodes
                    .BACKGROUND_ACTIVITY_PERMISSION_REQUIRED,
                message =
                    "请开启小米“后台弹出界面”权限后重试",
            )
        }
        return OutgoingCallNotifications.preflight(this)
    }

    private fun currentCallLineState(): CallLineState {
        val callState = runCatching {
            telephonyManager.callState
        }.getOrNull()
        return when (callState) {
            TelephonyManager.CALL_STATE_IDLE -> CallLineState.IDLE
            TelephonyManager.CALL_STATE_RINGING -> CallLineState.RINGING
            TelephonyManager.CALL_STATE_OFFHOOK -> CallLineState.OFFHOOK
            else -> CallLineState.UNKNOWN
        }
    }

    private fun defaultOutgoingPhoneAccount(): PhoneAccountHandle? {
        if (
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.READ_PHONE_STATE,
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return null
        }
        val telecomManager =
            getSystemService(TelecomManager::class.java) ?: return null
        return runCatching {
            telecomManager.getDefaultOutgoingPhoneAccount("tel")
        }.getOrNull()
    }

    private fun stopAfterCallSetupFailure() {
        running.set(false)
        serviceRunning.set(false)
        stopSelf()
    }

    private fun waitForCallLogMatch(
        expectedNumber: String,
        dialStartedAtMillis: Long,
        callEndedAtMillis: Long,
    ): CallMatch {
        val expectedSubscriptionId = defaultVoiceSubscriptionId()
        repeat(CALL_LOG_LOOKUP_ATTEMPTS) { attempt ->
            val records = readCallLog(
                dialStartedAtMillis,
                callEndedAtMillis,
            )
            val match = CallLogMatcher.match(
                expectedNumber = expectedNumber,
                dialStartedAtMillis = dialStartedAtMillis,
                callEndedAtMillis = callEndedAtMillis,
                records = records,
                expectedSubscriptionId = expectedSubscriptionId,
            )
            if (match.technicalResult != "UNKNOWN") {
                return match
            }
            if (attempt < CALL_LOG_LOOKUP_ATTEMPTS - 1) {
                sleepInterruptibly(1_000L)
            }
        }
        return CallMatch("UNKNOWN")
    }

    private fun readCallLog(
        dialStartedAtMillis: Long,
        callEndedAtMillis: Long,
    ): List<RecordedCall> {
        return when (
            val result = readCallLogResult(
                dialStartedAtMillis,
                callEndedAtMillis,
            )
        ) {
            is CallLogReadResult.Success -> result.records
            is CallLogReadResult.Failure -> emptyList()
        }
    }

    private fun readCallLogResult(
        dialStartedAtMillis: Long,
        callEndedAtMillis: Long,
    ): CallLogReadResult {
        if (
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.READ_CALL_LOG,
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return CallLogReadResult.Failure(
                "READ_CALL_LOG_NOT_GRANTED",
            )
        }
        val baseProjection = arrayOf(
            CallLog.Calls.NUMBER,
            CallLog.Calls.TYPE,
            CallLog.Calls.DATE,
            CallLog.Calls.DURATION,
        )
        val selection =
            "${CallLog.Calls.TYPE} = ? AND " +
                "${CallLog.Calls.DATE} BETWEEN ? AND ?"
        val args = arrayOf(
            CallLog.Calls.OUTGOING_TYPE.toString(),
            (dialStartedAtMillis - 5_000L).toString(),
            (callEndedAtMillis + 5_000L).toString(),
        )
        fun query(
            projection: Array<String>,
        ): Result<List<RecordedCall>> {
            return runCatching {
                val cursor = contentResolver.query(
                    CallLog.Calls.CONTENT_URI,
                    projection,
                    selection,
                    args,
                    "${CallLog.Calls.DATE} DESC",
                ) ?: error("CallLog query returned null")
                cursor.use {
                    val numberIndex = cursor.getColumnIndexOrThrow(
                        CallLog.Calls.NUMBER,
                    )
                    val typeIndex = cursor.getColumnIndexOrThrow(
                        CallLog.Calls.TYPE,
                    )
                    val dateIndex = cursor.getColumnIndexOrThrow(
                        CallLog.Calls.DATE,
                    )
                    val durationIndex = cursor.getColumnIndexOrThrow(
                        CallLog.Calls.DURATION,
                    )
                    val subscriptionIndex =
                        cursor.getColumnIndex("subscription_id")
                    buildList {
                        while (cursor.moveToNext()) {
                            add(
                                RecordedCall(
                                    number = cursor.getString(
                                        numberIndex,
                                    ).orEmpty(),
                                    type = cursor.getInt(typeIndex),
                                    timestampMillis = cursor.getLong(
                                        dateIndex,
                                    ),
                                    durationSeconds = cursor.getLong(
                                        durationIndex,
                                    ),
                                    subscriptionId =
                                        if (subscriptionIndex >= 0) {
                                            CallLogMatcher
                                                .normalizeSubscriptionId(
                                                    isNull = cursor.isNull(
                                                        subscriptionIndex,
                                                    ),
                                                    value = cursor.getInt(
                                                        subscriptionIndex,
                                                    ),
                                                )
                                        } else {
                                            null
                                        },
                                ),
                            )
                        }
                    }
                }
            }
        }
        val withSubscription = query(
            baseProjection + "subscription_id",
        )
        if (withSubscription.isSuccess) {
            return CallLogReadResult.Success(
                withSubscription.getOrDefault(emptyList()),
            )
        }
        val base = query(baseProjection)
        return base.fold(
            onSuccess = CallLogReadResult::Success,
            onFailure = {
                CallLogReadResult.Failure(
                    "CALL_LOG_QUERY_FAILED",
                )
            },
        )
    }

    private fun defaultVoiceSubscriptionId(): Int? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            return null
        }
        return runCatching {
            SubscriptionManager.getDefaultVoiceSubscriptionId()
        }.getOrNull()?.takeIf {
            it != SubscriptionManager.INVALID_SUBSCRIPTION_ID
        }
    }

    private fun reportProgressWithRetry(
        api: DialerApi,
        credentials: DeviceCredentials,
        commandId: String,
        event: String,
        progressSeconds: Int? = null,
        durationSeconds: Int? = null,
        startedAt: String? = null,
        endedAt: String? = null,
    ) {
        var retryDelay = 2_000L
        while (running.get()) {
            try {
                api.reportProgress(
                    credentials = credentials,
                    commandId = commandId,
                    event = event,
                    progressSeconds = progressSeconds,
                    durationSeconds = durationSeconds,
                    startedAt = startedAt,
                    endedAt = endedAt,
                )
                return
            } catch (error: DialerApiException) {
                if (
                    CallMonitorPolicy.isIdempotentProgressConflict(
                        event,
                        error,
                    )
                ) {
                    return
                }
                if (
                    DialErrorPolicy.authenticationFailureAction(
                        error,
                    ) != DialerAuthFailureAction.NONE ||
                    !DialErrorPolicy.isRetryable(error)
                ) {
                    throw DialErrorPolicy
                        .normalizedAuthenticationError(error)
                }
                sleepInterruptibly(
                    DialErrorPolicy.retryDelayMillis(
                        error,
                        retryDelay,
                    ),
                )
                retryDelay =
                    (retryDelay * 2).coerceAtMost(60_000L)
            }
        }
        throw ServiceStoppedException()
    }

    private fun completeWithRetry(
        api: DialerApi,
        credentials: DeviceCredentials,
        commandId: String,
        technicalResult: String,
        startedAt: String?,
        endedAt: String?,
        durationSeconds: Int,
        failureCode: String?,
    ) {
        var retryDelay = 2_000L
        while (running.get()) {
            try {
                api.complete(
                    credentials = credentials,
                    commandId = commandId,
                    technicalResult = technicalResult,
                    startedAt = startedAt,
                    endedAt = endedAt,
                    durationSeconds = durationSeconds,
                    failureCode = failureCode,
                )
                updateNotification("通话结果已提交，等待下一条")
                return
            } catch (error: DialerApiException) {
                if (
                    DialErrorPolicy.authenticationFailureAction(
                        error,
                    ) != DialerAuthFailureAction.NONE ||
                    !DialErrorPolicy.isRetryable(error)
                ) {
                    throw DialErrorPolicy
                        .normalizedAuthenticationError(error)
                }
                sleepInterruptibly(
                    DialErrorPolicy.retryDelayMillis(
                        error,
                        retryDelay,
                    ),
                )
                retryDelay =
                    (retryDelay * 2).coerceAtMost(60_000L)
            }
        }
        throw ServiceStoppedException()
    }

    private fun startCallHeartbeat(
        api: DialerApi,
        credentials: DeviceCredentials,
    ) {
        synchronized(heartbeatLock) {
            if (callHeartbeatFuture?.isDone == false) return
            callHeartbeatFuture = heartbeatExecutor
                .scheduleWithFixedDelay(
                    {
                        if (!running.get()) return@scheduleWithFixedDelay
                        try {
                            ensurePhonePermissions()
                        } catch (_: PermissionLostException) {
                            updateNotification(
                                "外呼权限已关闭，服务已停止",
                            )
                            running.set(false)
                            serviceRunning.set(false)
                            stopSelf()
                            return@scheduleWithFixedDelay
                        }
                        runCatching {
                            api.heartbeat(
                                credentials,
                                BuildConfig.VERSION_NAME,
                                activeCommandId.get(),
                            )
                        }.onFailure { error ->
                            if (error is DialerApiException) {
                                when (
                                    handleAuthenticationFailure(
                                        error,
                                        credentials,
                                    )
                                ) {
                                    AuthenticationFailureOutcome
                                        .IGNORE_STALE_REQUEST -> Unit
                                    AuthenticationFailureOutcome
                                        .NOT_AUTHENTICATION -> Unit
                                    else -> stopAfterFailure()
                                }
                            }
                        }
                    },
                    HEARTBEAT_INTERVAL_MS,
                    HEARTBEAT_INTERVAL_MS,
                    TimeUnit.MILLISECONDS,
                )
        }
    }

    private fun stopCallHeartbeat() {
        synchronized(heartbeatLock) {
            callHeartbeatFuture?.cancel(false)
            callHeartbeatFuture = null
        }
    }

    private fun handleAuthenticationFailure(
        error: DialerApiException,
        credentials: DeviceCredentials,
    ): AuthenticationFailureOutcome {
        return when (
            DialErrorPolicy.authenticationFailureAction(error)
        ) {
            DialerAuthFailureAction.INVALID_DEVICE -> {
                when (
                    compensateInvalidDevice(
                        credentials = credentials,
                        revoke = {
                            DialerApi(it.serverUrl).revoke(it)
                        },
                        clearIfTokenMatches = {
                            secureStore.clearIfTokenMatches(it)
                        },
                    )
                ) {
                    DeviceRevokeResolution.DEVICE_CLEARED -> {
                        dispatchMarkerStore.clear()
                        updateNotification(
                            "设备已失效，请重新配对",
                        )
                        AuthenticationFailureOutcome
                            .DEVICE_INVALIDATED
                    }
                    DeviceRevokeResolution.REVOKE_PENDING -> {
                        Log.e(
                            LOG_TAG,
                            DialErrorPolicy.DEVICE_REVOKE_PENDING,
                        )
                        updateNotification(
                            "设备撤销待重试，本地凭证已保留",
                        )
                        AuthenticationFailureOutcome
                            .DEVICE_REVOKE_PENDING
                    }
                    DeviceRevokeResolution.IGNORE_STALE_REQUEST ->
                        AuthenticationFailureOutcome
                            .IGNORE_STALE_REQUEST
                    DeviceRevokeResolution.LOCAL_STATE_UNAVAILABLE -> {
                        Log.e(
                            LOG_TAG,
                            DialErrorPolicy
                                .REVOKE_LOCAL_STATE_UNAVAILABLE,
                        )
                        updateNotification(
                            "设备已失效，但本地凭证清理失败",
                        )
                        AuthenticationFailureOutcome
                            .LOCAL_STATE_UNAVAILABLE
                    }
                }
            }
            DialerAuthFailureAction.AUTH_CONFIGURATION_ERROR -> {
                val errorCode =
                    DialErrorPolicy.AUTH_CONFIGURATION_ERROR
                Log.e(
                    LOG_TAG,
                    errorCode,
                )
                updateNotification(
                    "认证配置异常（$errorCode），设备凭证已保留",
                )
                AuthenticationFailureOutcome
                    .AUTH_CONFIGURATION_ERROR
            }
            DialerAuthFailureAction.NONE ->
                AuthenticationFailureOutcome.NOT_AUTHENTICATION
        }
    }

    private fun stopAfterFailure() {
        running.set(false)
        serviceRunning.set(false)
        stopSelf()
    }

    private fun ensurePhonePermissions() {
        val required = mutableListOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_PHONE_STATE,
        )
        if (
            required.any {
                ContextCompat.checkSelfPermission(this, it) !=
                    PackageManager.PERMISSION_GRANTED
            } ||
            (
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                    !Settings.canDrawOverlays(this)
                )
        ) {
            throw PermissionLostException()
        }
    }

    private fun postOutgoingCallNotification(
        command: DialCommand,
    ): CallSetupFailure? {
        val preflightFailure =
            OutgoingCallNotifications.preflight(this)
        if (preflightFailure != null) return preflightFailure
        val manager = NotificationManagerCompat.from(this)

        val launchIntent = Intent(this, OutgoingCallActivity::class.java)
            .setAction(OutgoingCallActivity.ACTION_LAUNCH_CALL)
            .putExtra(
                OutgoingCallActivity.EXTRA_COMMAND_ID,
                command.id,
            )
            .addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP,
            )
        val launchPendingIntent = PendingIntent.getActivity(
            this,
            OUTGOING_CALL_NOTIFICATION_ID,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or
                PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(
            this,
            OutgoingCallNotifications.OUTGOING_CHANNEL_ID,
        )
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("正在启动系统电话")
            .setContentText("手机尾号 ${command.phoneLast4} · 点击继续")
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setSound(null)
            .setAutoCancel(true)
            .setOngoing(false)
            .setOnlyAlertOnce(true)
            .setContentIntent(launchPendingIntent)
            .setFullScreenIntent(launchPendingIntent, true)
            .setTimeoutAfter(
                CallStartPolicy.IDLE_TIMEOUT_MILLIS + 2_000L,
            )
            .build()
        return try {
            manager.notify(
                OUTGOING_CALL_NOTIFICATION_ID,
                notification,
            )
            null
        } catch (_: SecurityException) {
            fullScreenIntentFailure(
                "通知权限不足，请允许通知并使用高优先级全屏通知",
            )
        } catch (_: Exception) {
            fullScreenIntentFailure(
                "无法显示全屏拨号通知，请检查通知设置",
            )
        }
    }

    private fun fullScreenIntentFailure(message: String) =
        CallSetupFailure(
            errorCode = CallSetupErrorCodes
                .FULL_SCREEN_INTENT_PERMISSION_REQUIRED,
            message = message,
        )

    private fun cancelOutgoingCallNotification() {
        runCatching {
            NotificationManagerCompat.from(this)
                .cancel(OUTGOING_CALL_NOTIFICATION_ID)
        }
    }

    private fun startForegroundSafely(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun updateNotification(text: String) {
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        runCatching {
            NotificationManagerCompat.from(this)
                .notify(NOTIFICATION_ID, buildNotification(text))
        }
    }

    private fun buildNotification(text: String): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or
                PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(
            this,
            OutgoingCallNotifications.SERVICE_CHANNEL_ID,
        )
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("LawLink 外呼")
            .setContentText(text)
            .setContentIntent(openApp)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build()
    }

    private fun sleepInterruptibly(milliseconds: Long) {
        Thread.sleep(milliseconds)
    }

    private fun iso(timestampMillis: Long): String {
        return SimpleDateFormat(
            "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
            Locale.US,
        ).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }.format(Date(timestampMillis))
    }

    private fun isoNow(): String = iso(System.currentTimeMillis())

    private fun parseIso(value: String?): Long? {
        if (value.isNullOrBlank()) return null
        return runCatching {
            SimpleDateFormat(
                "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
                Locale.US,
            ).apply {
                timeZone = TimeZone.getTimeZone("UTC")
                isLenient = false
            }.parse(value)?.time
        }.getOrNull()
    }

    private class PermissionLostException : Exception()
    private class ServiceStoppedException : Exception()

    private enum class AuthenticationFailureOutcome {
        NOT_AUTHENTICATION,
        IGNORE_STALE_REQUEST,
        DEVICE_INVALIDATED,
        DEVICE_REVOKE_PENDING,
        AUTH_CONFIGURATION_ERROR,
        LOCAL_STATE_UNAVAILABLE,
    }

    companion object {
        const val ACTION_START = "cn.hlhlawyer.lawlink.dialer.START"
        const val ACTION_STOP = "cn.hlhlawyer.lawlink.dialer.STOP"
        private const val NOTIFICATION_ID = 1701
        private const val OUTGOING_CALL_NOTIFICATION_ID = 1702
        private const val HEARTBEAT_INTERVAL_MS = 20_000L
        private const val CALL_LOG_LOOKUP_ATTEMPTS = 6
        private const val COMMITTED_UNCERTAIN_WAIT_MILLIS =
            5_000L
        private val CHINA_MOBILE_PATTERN =
            Regex("^1[3-9]\\d{9}$")
        private const val LOG_TAG = "LawLinkDialer"
        private val serviceRunning = AtomicBoolean(false)
        private val serviceActive = AtomicBoolean(false)

        fun isRunning(): Boolean = serviceRunning.get()
        fun isServiceActive(): Boolean = serviceActive.get()
    }
}
