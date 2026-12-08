package cn.hlhlawyer.lawlink.dialer

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

data class DeviceCredentials(
    val serverUrl: String,
    val deviceId: String,
    val token: String,
    val accountName: String? = null,
) {
    override fun toString(): String {
        return "DeviceCredentials(" +
            "serverUrl=$serverUrl, " +
            "deviceId=$deviceId, " +
            "token=***)"
    }
}

internal data class DialerRequestSpec(
    val method: String,
    val path: String,
    val token: String? = null,
    val body: String? = null,
) {
    val authorizationHeader: String?
        get() = token?.let { "Bearer $it" }

    override fun toString(): String {
        return "DialerRequestSpec(" +
            "method=$method, path=$path, token=***, body=$body)"
    }
}

data class PairResult(
    val credentials: DeviceCredentials,
    val deviceName: String,
    val accountName: String? = null,
)

data class DialCommand(
    val id: String,
    val clientName: String,
    val legalRepresentative: String? = null,
    val phone: String,
    val phoneLast4: String,
    val status: String,
    val expiresAt: String,
    val dialingAt: String?,
)

internal enum class DialSessionControlAction(val wireValue: String) {
    PAUSE("pause"),
    RESUME("resume"),
}

data class DialSessionSummary(
    val status: String,
    val pauseReason: String?,
    val currentCommandId: String?,
)

data class DialSessionStatus(
    val session: DialSessionSummary?,
    val deviceOnline: Boolean,
)

class DialerApiException(
    message: String,
    val statusCode: Int? = null,
    val errorCode: String? = null,
    val retryable: Boolean = false,
    val retryAfterMillis: Long? = null,
) : Exception(message)

private val DEVICE_FINGERPRINT_HASH_PATTERN =
    Regex("^[0-9a-f]{64}$")

internal fun buildPairRequestBody(
    code: String,
    deviceName: String,
    appVersion: String,
    fingerprintHash: String,
): JSONObject {
    if (!DEVICE_FINGERPRINT_HASH_PATTERN.matches(fingerprintHash)) {
        throw DialerApiException("设备指纹格式无效")
    }
    return JSONObject()
        .put("code", code)
        .put("deviceName", deviceName)
        .put("fingerprintHash", fingerprintHash)
        .put("platform", "ANDROID")
        .put("appVersion", appVersion)
}

internal fun buildRevokeRequestSpec(
    credentials: DeviceCredentials,
): DialerRequestSpec {
    return DialerRequestSpec(
        method = "POST",
        path = "/api/dialer/device/revoke",
        token = credentials.token,
        body = "{}",
    )
}

internal fun buildSessionStatusRequestSpec(
    credentials: DeviceCredentials,
): DialerRequestSpec {
    return DialerRequestSpec(
        method = "GET",
        path = "/api/dialer/session/status",
        token = credentials.token,
    )
}

internal fun buildSessionControlRequestSpec(
    credentials: DeviceCredentials,
    action: DialSessionControlAction,
): DialerRequestSpec {
    return DialerRequestSpec(
        method = "POST",
        path = "/api/dialer/session/control",
        token = credentials.token,
        body = JSONObject()
            .put("action", action.wireValue)
            .toString(),
    )
}

private val DIAL_SESSION_STATUSES = setOf(
    "ACTIVE",
    "PAUSED",
    "PAUSED_WECHAT",
)

internal fun parseDialSessionResponse(
    body: String,
): DialSessionSummary? {
    if (body.isBlank()) {
        throw DialerApiException("外呼会话服务返回空响应")
    }
    val response = runCatching { JSONObject(body) }
        .getOrElse {
            throw DialerApiException("外呼会话响应格式无效")
        }
    if (!response.has("session")) {
        throw DialerApiException("外呼会话响应缺少 session")
    }
    if (response.isNull("session")) return null
    val session = response.optJSONObject("session")
        ?: throw DialerApiException("外呼会话响应格式无效")
    val status = session.optString("status")
    if (status !in DIAL_SESSION_STATUSES) {
        throw DialerApiException("外呼会话状态无效")
    }
    return DialSessionSummary(
        status = status,
        pauseReason = session.optString("pauseReason")
            .takeIf(String::isNotBlank),
        currentCommandId = session.optString("currentCommandId")
            .takeIf(String::isNotBlank),
    )
}

internal fun parseDialSessionStatusResponse(
    body: String,
): DialSessionStatus {
    if (body.isBlank()) {
        throw DialerApiException("外呼会话服务返回空响应")
    }
    val response = runCatching { JSONObject(body) }
        .getOrElse {
            throw DialerApiException("外呼会话状态响应格式无效")
        }
    if (
        !response.has("deviceOnline") ||
        response.opt("deviceOnline") !is Boolean
    ) {
        throw DialerApiException("外呼会话状态响应缺少 deviceOnline")
    }
    return DialSessionStatus(
        session = parseDialSessionResponse(body),
        deviceOnline = response.getBoolean("deviceOnline"),
    )
}

internal fun parsePairResponse(
    response: JSONObject,
    serverUrl: String,
    fallbackDeviceName: String,
): PairResult {
    val token = response.optString("token")
    val device = response.optJSONObject("device")
    val deviceId = device?.optString("id").orEmpty()
    if (token.isBlank() || deviceId.isBlank()) {
        throw DialerApiException("配对响应不完整")
    }
    return PairResult(
        credentials = DeviceCredentials(
            serverUrl = serverUrl,
            deviceId = deviceId,
            token = token,
            accountName = response.optString("accountName")
                .takeIf(String::isNotBlank),
        ),
        deviceName = device?.optString("name")
            ?.takeIf(String::isNotBlank)
            ?: fallbackDeviceName,
        accountName = response.optString("accountName")
            .takeIf(String::isNotBlank),
    )
}

internal fun parseDialerApiResponseError(
    statusCode: Int,
    payload: String,
    retryAfterMillis: Long?,
): DialerApiException {
    val error = runCatching { JSONObject(payload) }.getOrNull()
    return DialerApiException(
        message = error?.optString("message")
            ?.takeIf(String::isNotBlank)
            ?: "外呼服务请求失败",
        statusCode = statusCode,
        errorCode = error?.optString("error")
            ?.takeIf(String::isNotBlank),
        retryable = error?.optBoolean("retryable") == true,
        retryAfterMillis = retryAfterMillis,
    )
}

private val DIAL_COMMAND_STATUSES = setOf(
    "PENDING",
    "RECEIVED",
    "DIALING",
    "CALL_ENDED",
    "COMPLETED",
    "EXPIRED",
    "CANCELED",
)

internal fun parseDialCommandResponse(body: String): DialCommand? {
    if (body.isBlank()) {
        throw DialerApiException("外呼服务返回空响应")
    }
    if (body.trim() == "null") return null
    val response = runCatching { JSONObject(body) }
        .getOrElse {
            throw DialerApiException("外呼指令响应格式无效")
        }
    val command = response.optJSONObject("command")
        ?: throw DialerApiException("外呼指令响应缺少命令")
    val id = command.optString("id")
    val phone = command.optString("phone")
    val status = command.optString("status")
    if (
        id.isBlank() ||
        phone.isBlank() ||
        status !in DIAL_COMMAND_STATUSES
    ) {
        throw DialerApiException("拨号指令格式无效")
    }
    return DialCommand(
        id = id,
        clientName = command.optString("clientName", "客户"),
        legalRepresentative = command
            .optString("legalRepresentative")
            .trim()
            .take(100)
            .takeIf { it.isNotBlank() && it != "null" },
        phone = phone,
        phoneLast4 = command.optString("phoneLast4"),
        status = status,
        expiresAt = command.optString("expiresAt"),
        dialingAt = command.optString("dialingAt")
            .takeIf(String::isNotBlank),
    )
}

class DialerApi(serverUrl: String) {
    private val baseUrl = normalizeServerUrl(serverUrl)

    fun pair(
        code: String,
        deviceName: String,
        appVersion: String,
        fingerprintHash: String,
    ): PairResult {
        val response = postJson(
            path = "/api/dialer/device/pair",
            body = buildPairRequestBody(
                code = code,
                deviceName = deviceName,
                appVersion = appVersion,
                fingerprintHash = fingerprintHash,
            ),
        )
        return parsePairResponse(
            response = response,
            serverUrl = baseUrl,
            fallbackDeviceName = deviceName,
        )
    }

    fun heartbeat(
        credentials: DeviceCredentials,
        appVersion: String,
        activeCommandId: String? = null,
    ) {
        val body = JSONObject()
            .put("deviceId", credentials.deviceId)
            .put("appVersion", appVersion)
        activeCommandId?.let {
            body.put("activeCommandId", it)
        }
        postJson(
            path = "/api/dialer/device/heartbeat",
            token = credentials.token,
            body = body,
        )
    }

    fun revoke(credentials: DeviceCredentials) {
        val spec = buildRevokeRequestSpec(credentials)
        request(
            method = spec.method,
            path = spec.path,
            token = spec.token,
            body = spec.body,
        )
    }

    fun sessionStatus(
        credentials: DeviceCredentials,
    ): DialSessionStatus {
        val spec = buildSessionStatusRequestSpec(credentials)
        val body = request(
            method = spec.method,
            path = spec.path,
            token = spec.token,
        )
        return parseDialSessionStatusResponse(body)
    }

    fun pauseSession(
        credentials: DeviceCredentials,
    ): DialSessionSummary? {
        return controlSession(
            credentials,
            DialSessionControlAction.PAUSE,
        )
    }

    fun resumeSession(
        credentials: DeviceCredentials,
    ): DialSessionSummary? {
        return controlSession(
            credentials,
            DialSessionControlAction.RESUME,
        )
    }

    private fun controlSession(
        credentials: DeviceCredentials,
        action: DialSessionControlAction,
    ): DialSessionSummary? {
        val spec = buildSessionControlRequestSpec(credentials, action)
        val body = request(
            method = spec.method,
            path = spec.path,
            token = spec.token,
            body = spec.body,
        )
        return parseDialSessionResponse(body)
    }

    fun nextCommand(credentials: DeviceCredentials): DialCommand? {
        val encodedDeviceId = URLEncoder.encode(
            credentials.deviceId,
            StandardCharsets.UTF_8.name(),
        )
        val body = request(
            method = "GET",
            path = "/api/dialer/commands/next?deviceId=$encodedDeviceId",
            token = credentials.token,
            readTimeoutMillis = 35_000,
        )
        return parseDialCommandResponse(body)
    }

    fun acknowledge(
        credentials: DeviceCredentials,
        commandId: String,
    ) {
        postJson(
            path = "/api/dialer/commands/${encodePath(commandId)}/ack",
            token = credentials.token,
            body = JSONObject().put("deviceId", credentials.deviceId),
        )
    }

    fun reportProgress(
        credentials: DeviceCredentials,
        commandId: String,
        event: String,
        progressSeconds: Int? = null,
        durationSeconds: Int? = null,
        startedAt: String? = null,
        endedAt: String? = null,
    ) {
        val body = JSONObject()
            .put("deviceId", credentials.deviceId)
            .put("event", event)
        progressSeconds?.let { body.put("progressSeconds", it) }
        durationSeconds?.let { body.put("durationSeconds", it) }
        startedAt?.let { body.put("startedAt", it) }
        endedAt?.let { body.put("endedAt", it) }
        postJson(
            path = "/api/dialer/commands/${encodePath(commandId)}/progress",
            token = credentials.token,
            body = body,
        )
    }

    fun complete(
        credentials: DeviceCredentials,
        commandId: String,
        technicalResult: String,
        startedAt: String?,
        endedAt: String?,
        durationSeconds: Int,
        failureCode: String? = null,
    ) {
        val body = JSONObject()
            .put("deviceId", credentials.deviceId)
            .put("technicalResult", technicalResult)
            .put("durationSeconds", durationSeconds)
        startedAt?.let { body.put("startedAt", it) }
        endedAt?.let { body.put("endedAt", it) }
        failureCode?.let { body.put("failureCode", it) }
        postJson(
            path = "/api/dialer/commands/${encodePath(commandId)}/complete",
            token = credentials.token,
            body = body,
        )
    }

    private fun postJson(
        path: String,
        body: JSONObject,
        token: String? = null,
    ): JSONObject {
        val response = request(
            method = "POST",
            path = path,
            token = token,
            body = body.toString(),
        )
        return if (response.isBlank()) JSONObject() else JSONObject(response)
    }

    private fun request(
        method: String,
        path: String,
        body: String? = null,
        token: String? = null,
        readTimeoutMillis: Int = 15_000,
    ): String {
        val connection = URI("$baseUrl$path").toURL()
            .openConnection() as HttpURLConnection
        return try {
            connection.requestMethod = method
            connection.connectTimeout = 15_000
            connection.readTimeout = readTimeoutMillis
            connection.useCaches = false
            connection.instanceFollowRedirects = false
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty(
                "User-Agent",
                "LawLink-Dialer/${BuildConfig.VERSION_NAME}",
            )
            token?.let {
                connection.setRequestProperty(
                    "Authorization",
                    "Bearer $it",
                )
            }
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty(
                    "Content-Type",
                    "application/json; charset=utf-8",
                )
                connection.outputStream.use { output ->
                    output.write(body.toByteArray(StandardCharsets.UTF_8))
                }
            }
            val status = connection.responseCode
            val payload = (
                if (status in 200..299) {
                    connection.inputStream
                } else {
                    connection.errorStream
                }
                )?.bufferedReader(StandardCharsets.UTF_8)?.use {
                it.readText()
            }.orEmpty()
            if (status !in 200..299) {
                throw parseDialerApiResponseError(
                    statusCode = status,
                    payload = payload,
                    retryAfterMillis = parseRetryAfterMillis(
                        connection.getHeaderField("Retry-After"),
                    ),
                )
            }
            payload
        } catch (error: DialerApiException) {
            throw error
        } catch (error: Exception) {
            throw DialerApiException(
                message = "无法连接外呼服务",
                retryable = true,
            )
        } finally {
            connection.disconnect()
        }
    }

    private fun normalizeServerUrl(raw: String): String {
        val normalized = raw.trim().trimEnd('/')
        val uri = runCatching { URI(normalized) }.getOrNull()
        if (
            uri?.scheme != "https" ||
            uri.host.isNullOrBlank() ||
            uri.rawUserInfo != null ||
            uri.rawQuery != null ||
            uri.rawFragment != null ||
            uri.rawPath
                ?.split('/')
                ?.any { it == "." || it == ".." } == true
        ) {
            throw IllegalArgumentException(
                "服务器地址必须是不含账号、参数或片段的 HTTPS 地址",
            )
        }
        return normalized
    }

    private fun parseRetryAfterMillis(value: String?): Long? {
        val seconds = value?.trim()?.toLongOrNull() ?: return null
        return (seconds * 1_000L).coerceAtLeast(0L)
    }

    private fun encodePath(value: String): String {
        return URLEncoder.encode(
            value,
            StandardCharsets.UTF_8.name(),
        ).replace("+", "%20")
    }
}
