package cn.hlhlawyer.lawlink.dialer

import java.util.concurrent.atomic.AtomicReference

data class DialerRuntimeSnapshot(
    val commandId: String? = null,
    val clientName: String? = null,
    val legalRepresentative: String? = null,
    val phoneLast4: String? = null,
    val phase: String = "IDLE",
    val technicalResult: String? = null,
    val startedAtMillis: Long? = null,
    val endedAtMillis: Long? = null,
    val message: String? = null,
    val updatedAtMillis: Long = System.currentTimeMillis(),
)

object DialerRuntimeState {
    private val current = AtomicReference(
        DialerRuntimeSnapshot(),
    )

    fun snapshot(): DialerRuntimeSnapshot = current.get()

    fun begin(command: DialCommand) {
        current.set(
            DialerRuntimeSnapshot(
                commandId = command.id,
                clientName = command.clientName,
                legalRepresentative = command.legalRepresentative,
                phoneLast4 = command.phoneLast4,
                phase = "PREPARING",
                message = "正在准备外呼",
            ),
        )
    }

    fun update(
        commandId: String,
        phase: String,
        message: String? = null,
        startedAtMillis: Long? = null,
        endedAtMillis: Long? = null,
    ) {
        updateCurrent { previous ->
            if (previous.commandId != commandId) previous
            else previous.copy(
                phase = phase,
                message = message,
                startedAtMillis =
                    startedAtMillis ?: previous.startedAtMillis,
                endedAtMillis =
                    endedAtMillis ?: previous.endedAtMillis,
                updatedAtMillis = System.currentTimeMillis(),
            )
        }
    }

    fun completed(
        commandId: String,
        technicalResult: String,
        message: String,
        endedAtMillis: Long,
    ) {
        updateCurrent { previous ->
            if (previous.commandId != commandId) previous
            else previous.copy(
                phase = "COMPLETED",
                technicalResult = technicalResult,
                endedAtMillis = endedAtMillis,
                message = message,
                updatedAtMillis = System.currentTimeMillis(),
            )
        }
    }

    fun failed(commandId: String, message: String) {
        updateCurrent { previous ->
            if (previous.commandId != commandId) previous
            else previous.copy(
                phase = "FAILED",
                message = message,
                endedAtMillis = System.currentTimeMillis(),
                updatedAtMillis = System.currentTimeMillis(),
            )
        }
    }

    private inline fun updateCurrent(
        transform: (DialerRuntimeSnapshot) -> DialerRuntimeSnapshot,
    ) {
        while (true) {
            val previous = current.get()
            val next = transform(previous)
            if (current.compareAndSet(previous, next)) return
        }
    }
}
