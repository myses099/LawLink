package cn.hlhlawyer.lawlink.dialer

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.provider.CallLog
import android.provider.Settings
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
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

@Suppress("DEPRECATION")
class OutboundDialService : Service() {
    private val running = AtomicBoolean(false)
    private val executor = Executors.newSingleThreadExecutor()
    private val heartbeatExecutor: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor()
    private val heartbeatLock = Any()
    private var callHeartbeatFuture: ScheduledFuture<*>? = null
    private lateinit var secureStore: DialerSecureStore
    private lateinit var telephonyManager: TelephonyManager

    override fun onCreate() {
        super.onCreate()
        secureStore = DialerSecureStore(this)
        telephonyManager =
            getSystemService(TELEPHONY_SERVICE) as TelephonyManager
        createNotificationChannel()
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
        super.onDestroy()
    }

    private fun pollLoop() {
        var backoffMillis = 2_000L
        var lastHeartbeatAt = 0L
        try {
            while (running.get()) {
                val credentials = secureStore.load()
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
                        )
                        lastHeartbeatAt = now
                    }
                    updateNotification("等待电脑端下发外呼")
                    val command = api.nextCommand(credentials)
                    if (command == null) {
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
                    if (
                        error.statusCode == 401 ||
                        error.statusCode == 403
                    ) {
                        secureStore.clear()
                        updateNotification("设备已失效，请重新配对")
                        break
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
                    updateNotification("外呼服务异常，稍后自动重试")
                    sleepInterruptibly(backoffMillis)
                    backoffMillis =
                        (backoffMillis * 2).coerceAtMost(60_000L)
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
        ensurePhonePermissions()
        updateNotification("正在执行外呼任务")
        startCallHeartbeat(api, credentials)
        try {
            when (command.status) {
                "PENDING" -> startNewCall(api, credentials, command)
                "RECEIVED" -> {
                    if (command.dialingAt == null) {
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
                    } else {
                        recoverExistingCall(
                            api,
                            credentials,
                            command,
                            parseIso(command.dialingAt),
                        )
                    }
                }
                "DIALING", "CALL_ENDED" -> recoverExistingCall(
                    api,
                    credentials,
                    command,
                    parseIso(command.dialingAt),
                )
                else -> return
            }
        } finally {
            stopCallHeartbeat()
        }
    }

    private fun startNewCall(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
    ) {
        val normalizedPhone = CallLogMatcher.normalizeNumber(command.phone)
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

        api.acknowledge(credentials, command.id)
        val startedAtMillis = System.currentTimeMillis()
        reportProgressWithRetry(
            api = api,
            credentials = credentials,
            commandId = command.id,
            event = "DIALING",
            startedAt = iso(startedAtMillis),
        )
        val callIntent = Intent(
            Intent.ACTION_CALL,
            Uri.fromParts("tel", normalizedPhone, null),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            startActivity(callIntent)
        } catch (_: Exception) {
            completeWithRetry(
                api = api,
                credentials = credentials,
                commandId = command.id,
                technicalResult = "FAILED",
                startedAt = iso(startedAtMillis),
                endedAt = isoNow(),
                durationSeconds = 0,
                failureCode = "DIAL_FAILED",
            )
            return
        }

        monitorCallAndComplete(
            api = api,
            credentials = credentials,
            command = command,
            startedAtMillis = startedAtMillis,
        )
    }

    private fun recoverExistingCall(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        dialingAtMillis: Long?,
    ) {
        val startedAtMillis = dialingAtMillis
            ?: System.currentTimeMillis()
        monitorCallAndComplete(
            api = api,
            credentials = credentials,
            command = command,
            startedAtMillis = startedAtMillis,
        )
    }

    private fun monitorCallAndComplete(
        api: DialerApi,
        credentials: DeviceCredentials,
        command: DialCommand,
        startedAtMillis: Long,
    ) {
        val offhookElapsedMillis =
            CallTiming.restoredElapsedBaseline(
                nowElapsedMillis = SystemClock.elapsedRealtime(),
                nowWallMillis = System.currentTimeMillis(),
                dialingAtMillis = startedAtMillis,
            )
        var observedActive = false
        val waitDeadline =
            SystemClock.elapsedRealtime() + CALL_START_TIMEOUT_MS
        while (
            running.get() &&
            SystemClock.elapsedRealtime() < waitDeadline
        ) {
            val state = runCatching {
                telephonyManager.callState
            }.getOrDefault(TelephonyManager.CALL_STATE_IDLE)
            if (state != TelephonyManager.CALL_STATE_IDLE) {
                observedActive = true
                break
            }
            sleepInterruptibly(500L)
        }

        val callLogGranted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.READ_CALL_LOG,
        ) == PackageManager.PERMISSION_GRANTED
        var sentSixtySecondProgress = false
        if (CallMonitorPolicy.shouldWaitForIdle(observedActive)) {
            while (running.get()) {
                ensurePhonePermissions()
                val state = runCatching {
                    telephonyManager.callState
                }.getOrDefault(TelephonyManager.CALL_STATE_IDLE)
                if (state == TelephonyManager.CALL_STATE_IDLE) {
                    break
                }
                val elapsedSeconds = (
                    (SystemClock.elapsedRealtime() -
                        offhookElapsedMillis) / 1_000L
                    ).toInt()
                if (CallMonitorPolicy.shouldReportProgress(
                        callLogGranted = callLogGranted,
                        alreadyReported = sentSixtySecondProgress,
                        elapsedSeconds = elapsedSeconds.toLong(),
                        thresholdSeconds = WECHAT_PAUSE_SECONDS.toLong(),
                    )
                ) {
                    runCatching {
                        api.reportProgress(
                            credentials = credentials,
                            commandId = command.id,
                            event = "PROGRESS",
                            progressSeconds = WECHAT_PAUSE_SECONDS,
                        )
                    }
                    sentSixtySecondProgress = true
                }
                sleepInterruptibly(500L)
            }
        }

        val endedAtMillis = System.currentTimeMillis()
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
            } else {
                null
            },
        )
    }

    private fun waitForCallLogMatch(
        expectedNumber: String,
        dialStartedAtMillis: Long,
        callEndedAtMillis: Long,
    ): CallMatch {
        val expectedSubscriptionId = defaultVoiceSubscriptionId()
        repeat(CALL_LOG_LOOKUP_ATTEMPTS) { attempt ->
            val records = readCallLog(
                expectedNumber,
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
        expectedNumber: String,
        dialStartedAtMillis: Long,
        callEndedAtMillis: Long,
    ): List<RecordedCall> {
        val baseProjection = arrayOf(
            CallLog.Calls.NUMBER,
            CallLog.Calls.TYPE,
            CallLog.Calls.DATE,
            CallLog.Calls.DURATION,
        )
        val normalizedNumber =
            CallLogMatcher.normalizeNumber(expectedNumber)
        val numberVariants = linkedSetOf(
            normalizedNumber,
            "+86$normalizedNumber",
            "86$normalizedNumber",
        )
        val numberSelection = numberVariants.joinToString(
            separator = " OR ",
        ) {
            "${CallLog.Calls.NUMBER} = ?"
        }
        val selection =
            "${CallLog.Calls.TYPE} = ? AND " +
                "${CallLog.Calls.DATE} BETWEEN ? AND ? AND " +
                "($numberSelection)"
        val args = (
            listOf(
            CallLog.Calls.OUTGOING_TYPE.toString(),
            (dialStartedAtMillis - 5_000L).toString(),
            (callEndedAtMillis + 5_000L).toString(),
            ) + numberVariants
            ).toTypedArray()
        fun query(projection: Array<String>): List<RecordedCall> {
            return runCatching {
                contentResolver.query(
                    CallLog.Calls.CONTENT_URI,
                    projection,
                    selection,
                    args,
                    "${CallLog.Calls.DATE} DESC",
                )?.use { cursor ->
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
                                            cursor.getInt(
                                                subscriptionIndex,
                                            )
                                        } else {
                                            null
                                        },
                                ),
                            )
                        }
                    }
                }.orEmpty()
            }.getOrDefault(emptyList())
        }
        val withSubscription = query(
            baseProjection + "subscription_id",
        )
        return withSubscription.ifEmpty {
            query(baseProjection)
        }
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
                    error.statusCode == 401 ||
                    error.statusCode == 403 ||
                    !DialErrorPolicy.isRetryable(error)
                ) {
                    throw error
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
                    error.statusCode == 401 ||
                    error.statusCode == 403 ||
                    !DialErrorPolicy.isRetryable(error)
                ) {
                    throw error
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
                            )
                        }.onFailure { error ->
                            if (
                                error is DialerApiException &&
                                (
                                    error.statusCode == 401 ||
                                        error.statusCode == 403
                                    )
                            ) {
                                secureStore.clear()
                                updateNotification(
                                    "设备已失效，请重新配对",
                                )
                                running.set(false)
                                serviceRunning.set(false)
                                stopSelf()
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

    private fun ensurePhonePermissions() {
        val required = mutableListOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_PHONE_STATE,
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            required += Manifest.permission.POST_NOTIFICATIONS
        }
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

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager =
            getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            "LawLink 外呼服务",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "保持受控外呼服务和当前通话状态"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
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
        return NotificationCompat.Builder(this, CHANNEL_ID)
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

    companion object {
        const val ACTION_START = "cn.hlhlawyer.lawlink.dialer.START"
        const val ACTION_STOP = "cn.hlhlawyer.lawlink.dialer.STOP"
        private const val CHANNEL_ID = "lawlink_outbound_calls"
        private const val NOTIFICATION_ID = 1701
        private const val HEARTBEAT_INTERVAL_MS = 20_000L
        private const val CALL_START_TIMEOUT_MS = 25_000L
        private const val WECHAT_PAUSE_SECONDS = 60
        private const val CALL_LOG_LOOKUP_ATTEMPTS = 6
        private val CHINA_MOBILE_PATTERN =
            Regex("^1[3-9]\\d{9}$")
        private val serviceRunning = AtomicBoolean(false)

        fun isRunning(): Boolean = serviceRunning.get()
    }
}
