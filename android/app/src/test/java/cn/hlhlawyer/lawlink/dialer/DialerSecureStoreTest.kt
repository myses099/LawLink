package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class DialerSecureStoreTest {
    @Test
    fun `预检不覆盖已有凭证且写读探针失败时抛错`() {
        val backend = InMemoryDialerSecureStoreBackend()
        val store = DialerSecureStore(backend)
        store.save(
            DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "existing-token",
                "王律师",
            ),
        )

        store.preflight()
        assertEquals("existing-token", store.load()?.token)
        assertEquals("王律师", store.load()?.accountName)

        backend.probeSucceeds = false
        val error = assertThrows(DialerSecureStoreException::class.java) {
            store.preflight()
        }
        assertEquals(
            DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
            error.code,
        )
        assertEquals("existing-token", store.load()?.token)
    }

    @Test
    fun `absent 与读取故障必须区分`() {
        val backend = InMemoryDialerSecureStoreBackend()
        val store = DialerSecureStore(backend)

        assertNull(store.load())

        backend.readFailure = IllegalStateException("keystore unavailable")
        val error = assertThrows(DialerSecureStoreException::class.java) {
            store.load()
        }
        assertEquals(
            DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
            error.code,
        )
    }

    @Test
    fun `clear commit 失败必须抛错且不能伪装成功`() {
        val backend = InMemoryDialerSecureStoreBackend()
        val store = DialerSecureStore(backend)
        store.save(
            DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "secret-token",
            ),
        )
        backend.clearSucceeds = false
        backend.resetSucceeds = false

        val error = assertThrows(DialerSecureStoreException::class.java) {
            store.clear()
        }
        assertEquals(
            DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
            error.code,
        )
        assertEquals("secret-token", backend.raw.token)
    }

    @Test
    fun `compare and clear 仅清除完全匹配的旧 token`() {
        val backend = InMemoryDialerSecureStoreBackend()
        val store = DialerSecureStore(backend)
        store.save(
            DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "old-token",
            ),
        )

        assertEquals(
            ClearIfTokenMatchesResult.CLEARED,
            store.clearIfTokenMatches("old-token"),
        )
        assertNull(store.load())
    }
}

internal class InMemoryDialerSecureStoreBackend :
    DialerSecureStoreBackend {
    var raw = RawDialerCredentials()
    var readFailure: Exception? = null
    var writeSucceeds = true
    var probeSucceeds = true
    var clearSucceeds = true
    var resetSucceeds = true

    override fun read(): RawDialerCredentials {
        readFailure?.let { throw it }
        return raw.copy()
    }

    override fun write(credentials: DeviceCredentials): Boolean {
        if (!writeSucceeds) return false
        raw = RawDialerCredentials(
            serverUrl = credentials.serverUrl,
            deviceId = credentials.deviceId,
            token = credentials.token,
            accountName = credentials.accountName,
        )
        return true
    }

    override fun probe(): Boolean = probeSucceeds

    override fun clear(): Boolean {
        if (!clearSucceeds) return false
        raw = RawDialerCredentials()
        return true
    }

    override fun reset(): Boolean {
        if (!resetSucceeds) return false
        raw = RawDialerCredentials()
        return true
    }
}
