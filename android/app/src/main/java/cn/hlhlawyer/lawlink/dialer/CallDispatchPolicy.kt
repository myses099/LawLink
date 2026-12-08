package cn.hlhlawyer.lawlink.dialer

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

internal enum class CallDispatchStage {
    DISPATCHING,
    DISPATCHED,
}

internal data class CallDispatchMarker(
    val commandId: String,
    val numberHmac: String,
    val stage: CallDispatchStage,
    val createdAtMillis: Long,
)

internal data class StoredCallDispatchMarker(
    val commandId: String,
    val numberHmac: String,
    val stage: CallDispatchStage,
    val createdAtMillis: Long,
)

internal interface CallDispatchMarkerBackend {
    fun read(): StoredCallDispatchMarker?
    fun write(marker: StoredCallDispatchMarker): Boolean
    fun clear(): Boolean
}

internal sealed interface CallLogReadResult {
    data class Success(
        val records: List<RecordedCall>,
    ) : CallLogReadResult

    data class Failure(
        val reason: String,
    ) : CallLogReadResult
}

internal enum class CallDispatchIdleEvidence {
    RECORDED,
    NO_RECORD,
    UNAVAILABLE,
}

internal enum class CallDispatchRecoveryDecision {
    IGNORE,
    RESUME,
    UNCERTAIN,
}

internal class CallDispatchPhoneHasher(key: ByteArray) {
    private val keyBytes = key.copyOf()

    init {
        require(keyBytes.isNotEmpty()) { "HMAC key must not be empty" }
    }

    fun hash(phone: String): String {
        val normalized = CallLogMatcher.normalizeNumber(phone)
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(keyBytes, "HmacSHA256"))
        return mac.doFinal(
            normalized.toByteArray(Charsets.UTF_8),
        ).joinToString(separator = "") {
            "%02x".format(Locale.ROOT, it.toInt() and 0xff)
        }
    }

    fun matches(expectedHmac: String, phone: String): Boolean {
        return MessageDigest.isEqual(
            expectedHmac.toByteArray(Charsets.UTF_8),
            hash(phone).toByteArray(Charsets.UTF_8),
        )
    }
}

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

internal object CallDispatchWaitPolicy {
    fun shouldRecheckMarker(state: CallLineState): Boolean {
        return state == CallLineState.OFFHOOK
    }

    fun elapsedMillisForDecision(
        marker: CallDispatchMarker?,
        nowMillis: Long,
        waitStartedAtElapsedMillis: Long,
        nowElapsedMillis: Long,
    ): Long {
        return marker?.let {
            (nowMillis - it.createdAtMillis).coerceAtLeast(0L)
        } ?: (
            nowElapsedMillis - waitStartedAtElapsedMillis
            ).coerceAtLeast(0L)
    }
}

internal object CallDispatchMarkerPolicy {
    const val TTL_MILLIS = 24 * 60 * 60 * 1_000L
    const val LEGACY_UNCERTAIN_HMAC = "legacy_uncertain"

    fun isExpired(
        marker: CallDispatchMarker,
        nowMillis: Long,
    ): Boolean {
        val ageMillis = nowMillis - marker.createdAtMillis
        return ageMillis < 0L || ageMillis > TTL_MILLIS
    }

    fun restartDecision(
        marker: CallDispatchMarker,
        commandId: String,
        numberMatches: Boolean,
        nowMillis: Long,
    ): CallDispatchRecoveryDecision {
        if (
            marker.commandId != commandId ||
            isExpired(marker, nowMillis)
        ) {
            return CallDispatchRecoveryDecision.IGNORE
        }
        if (
            marker.numberHmac == LEGACY_UNCERTAIN_HMAC
        ) {
            return CallDispatchRecoveryDecision.UNCERTAIN
        }
        if (!numberMatches) {
            return CallDispatchRecoveryDecision.IGNORE
        }
        return when (marker.stage) {
            CallDispatchStage.DISPATCHING ->
                CallDispatchRecoveryDecision.UNCERTAIN
            CallDispatchStage.DISPATCHED ->
                CallDispatchRecoveryDecision.RESUME
        }
    }
}

internal object CallDispatchEvidencePolicy {
    fun evaluate(
        result: CallLogReadResult,
        expectedNumber: String,
    ): CallDispatchIdleEvidence {
        if (result is CallLogReadResult.Failure) {
            return CallDispatchIdleEvidence.UNAVAILABLE
        }
        val records = (result as CallLogReadResult.Success).records
        val normalized =
            CallLogMatcher.normalizeNumber(expectedNumber)
        val matched = records.any { record ->
            record.type == CallLogMatcher.OUTGOING_CALL_TYPE &&
                CallLogMatcher.normalizeNumber(record.number) ==
                normalized
        }
        return if (matched) {
            CallDispatchIdleEvidence.RECORDED
        } else {
            CallDispatchIdleEvidence.NO_RECORD
        }
    }
}

internal class CallDispatchMarkerStore(
    private val backend: CallDispatchMarkerBackend,
    private val phoneHasher: CallDispatchPhoneHasher,
    private val nowMillis: () -> Long = System::currentTimeMillis,
) {
    constructor(context: Context) : this(
        backend = AndroidCallDispatchMarkerBackend(
            context.applicationContext,
        ),
        phoneHasher = CallDispatchPhoneHasher(
            AndroidCallDispatchSecretStore(
                context.applicationContext,
            ).loadOrCreate(),
        ),
    )

    fun begin(
        commandId: String,
        phone: String,
    ): CallDispatchMarker? {
        val marker = CallDispatchMarker(
            commandId = commandId,
            numberHmac = phoneHasher.hash(phone),
            stage = CallDispatchStage.DISPATCHING,
            createdAtMillis = nowMillis(),
        )
        return if (persistAndVerify(marker)) {
            marker
        } else {
            runCatching { backend.clear() }
            null
        }
    }

    fun markDispatched(
        marker: CallDispatchMarker,
    ): CallDispatchMarker? {
        val updated = marker.copy(
            stage = CallDispatchStage.DISPATCHED,
        )
        return updated.takeIf(::persistAndVerify)
    }

    fun load(): CallDispatchMarker? {
        val stored = backend.read() ?: return null
        val marker = stored.toMarker()
        if (
            marker.commandId.isBlank() ||
            marker.numberHmac.isBlank() ||
            marker.createdAtMillis <= 0L ||
            CallDispatchMarkerPolicy.isExpired(
                marker,
                nowMillis(),
            )
        ) {
            clear()
            return null
        }
        return marker
    }

    fun restartDecision(
        marker: CallDispatchMarker,
        commandId: String,
        phone: String,
    ): CallDispatchRecoveryDecision {
        return CallDispatchMarkerPolicy.restartDecision(
            marker = marker,
            commandId = commandId,
            numberMatches = phoneHasher.matches(
                marker.numberHmac,
                phone,
            ),
            nowMillis = nowMillis(),
        )
    }

    fun isTakeoverCandidate(
        marker: CallDispatchMarker,
        commandId: String,
        phone: String,
    ): Boolean {
        return restartDecision(
            marker = marker,
            commandId = commandId,
            phone = phone,
        ) != CallDispatchRecoveryDecision.IGNORE
    }

    fun clear() {
        runCatching { backend.clear() }
    }

    private fun persistAndVerify(
        marker: CallDispatchMarker,
    ): Boolean {
        val stored = marker.toStored()
        return runCatching {
            backend.write(stored) && backend.read() == stored
        }.getOrDefault(false)
    }
}

private fun CallDispatchMarker.toStored() =
    StoredCallDispatchMarker(
        commandId = commandId,
        numberHmac = numberHmac,
        stage = stage,
        createdAtMillis = createdAtMillis,
    )

private fun StoredCallDispatchMarker.toMarker() =
    CallDispatchMarker(
        commandId = commandId,
        numberHmac = numberHmac,
        stage = stage,
        createdAtMillis = createdAtMillis,
    )

@SuppressLint("ApplySharedPref")
private class AndroidCallDispatchMarkerBackend(
    context: Context,
) : CallDispatchMarkerBackend {
    private val preferences = context.getSharedPreferences(
        PREFERENCES_NAME,
        Context.MODE_PRIVATE,
    )

    override fun read(): StoredCallDispatchMarker? {
        if (
            preferences.contains(LEGACY_PLAINTEXT_PHONE_FIELD) ||
            preferences.contains(LEGACY_KEY_DISPATCHED_AT)
        ) {
            val commandId = preferences.getString(
                KEY_COMMAND_ID,
                null,
            )?.trim()?.takeIf(String::isNotEmpty)
            val createdAt = preferences.getLong(
                LEGACY_KEY_DISPATCHED_AT,
                0L,
            )
            if (commandId == null || createdAt <= 0L) {
                preferences.edit().clear().commit()
                return null
            }
            val migrated = StoredCallDispatchMarker(
                commandId = commandId,
                numberHmac =
                    CallDispatchMarkerPolicy
                        .LEGACY_UNCERTAIN_HMAC,
                stage = CallDispatchStage.DISPATCHING,
                createdAtMillis = createdAt,
            )
            preferences.edit()
                .clear()
                .putString(KEY_COMMAND_ID, migrated.commandId)
                .putString(KEY_NUMBER_HMAC, migrated.numberHmac)
                .putString(KEY_STAGE, migrated.stage.name)
                .putLong(KEY_CREATED_AT, migrated.createdAtMillis)
                .commit()
            return migrated
        }
        val commandId = preferences.getString(
            KEY_COMMAND_ID,
            null,
        )?.trim()?.takeIf(String::isNotEmpty) ?: return null
        val numberHmac = preferences.getString(
            KEY_NUMBER_HMAC,
            null,
        )?.trim()?.takeIf(String::isNotEmpty) ?: return null
        val stage = preferences.getString(KEY_STAGE, null)
            ?.let {
                runCatching {
                    CallDispatchStage.valueOf(it)
                }.getOrNull()
            }
            ?: return null
        val createdAt = preferences.getLong(KEY_CREATED_AT, 0L)
        if (createdAt <= 0L) return null
        return StoredCallDispatchMarker(
            commandId = commandId,
            numberHmac = numberHmac,
            stage = stage,
            createdAtMillis = createdAt,
        )
    }

    override fun write(
        marker: StoredCallDispatchMarker,
    ): Boolean {
        return preferences.edit()
            .putString(KEY_COMMAND_ID, marker.commandId)
            .putString(KEY_NUMBER_HMAC, marker.numberHmac)
            .putString(KEY_STAGE, marker.stage.name)
            .putLong(KEY_CREATED_AT, marker.createdAtMillis)
            .remove(LEGACY_PLAINTEXT_PHONE_FIELD)
            .remove(LEGACY_KEY_DISPATCHED_AT)
            .commit()
    }

    override fun clear(): Boolean {
        return preferences.edit().clear().commit()
    }

    companion object {
        private const val PREFERENCES_NAME =
            "lawlink_call_dispatch"
        private const val KEY_COMMAND_ID = "command_id"
        private const val KEY_NUMBER_HMAC = "number_hmac"
        private const val KEY_STAGE = "dispatch_stage"
        private const val KEY_CREATED_AT = "created_at"
        private const val LEGACY_PLAINTEXT_PHONE_FIELD = "phone"
        private const val LEGACY_KEY_DISPATCHED_AT =
            "dispatched_at"
    }
}

@Suppress("DEPRECATION")
private class AndroidCallDispatchSecretStore(
    private val context: Context,
) {
    fun loadOrCreate(): ByteArray {
        val preferences = openPreferences()
        val existing = preferences.getString(KEY_HMAC_SECRET, null)
        decodeHex(existing)?.takeIf { it.size >= MIN_KEY_BYTES }
            ?.let { return it }

        val generated = ByteArray(MIN_KEY_BYTES)
        SecureRandom().nextBytes(generated)
        val encoded = generated.toHex()
        check(
            preferences.edit()
                .putString(KEY_HMAC_SECRET, encoded)
                .commit(),
        ) {
            "无法保存外呼派发 HMAC 密钥"
        }
        return checkNotNull(decodeHex(
            preferences.getString(KEY_HMAC_SECRET, null),
        )) {
            "外呼派发 HMAC 密钥写入后不可读"
        }
    }

    private fun openPreferences(): SharedPreferences {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            context,
            FILE_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    private fun decodeHex(value: String?): ByteArray? {
        if (
            value.isNullOrBlank() ||
            value.length % 2 != 0 ||
            value.any { it.digitToIntOrNull(16) == null }
        ) {
            return null
        }
        return ByteArray(value.length / 2) { index ->
            value.substring(index * 2, index * 2 + 2)
                .toInt(16)
                .toByte()
        }
    }

    private fun ByteArray.toHex(): String {
        return joinToString(separator = "") {
            "%02x".format(Locale.ROOT, it.toInt() and 0xff)
        }
    }

    companion object {
        private const val FILE_NAME =
            "lawlink_call_dispatch_secure"
        private const val KEY_HMAC_SECRET = "number_hmac_key"
        private const val MIN_KEY_BYTES = 32
    }
}
