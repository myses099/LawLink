package cn.hlhlawyer.lawlink.dialer

object CallTiming {
    fun elapsedMillis(startedAtMillis: Long, endedAtMillis: Long): Long {
        return (endedAtMillis - startedAtMillis).coerceAtLeast(0L)
    }

    fun elapsedSeconds(startedAtMillis: Long, endedAtMillis: Long): Long {
        return elapsedMillis(startedAtMillis, endedAtMillis) / 1_000L
    }

    fun restoredElapsedBaseline(
        nowElapsedMillis: Long,
        nowWallMillis: Long,
        dialingAtMillis: Long,
    ): Long {
        return nowElapsedMillis - elapsedMillis(
            dialingAtMillis,
            nowWallMillis,
        )
    }
}
