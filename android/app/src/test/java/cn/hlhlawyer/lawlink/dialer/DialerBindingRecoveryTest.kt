package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class DialerBindingRecoveryTest {
    private val credentials = DeviceCredentials(
        serverUrl = "https://crm.example.com",
        deviceId = "device-a",
        token = "old-token",
    )

    @Before
    fun clearPendingCompensation() {
        DialerPairingCompensationState.clear()
    }

    @Test
    fun `权限丢失收到 INVALID_DEVICE 后先 revoke 再清理`() {
        val calls = mutableListOf<String>()

        val result = compensateInvalidDevice(
            credentials = credentials,
            revoke = { calls += "revoke" },
            clearIfTokenMatches = { token ->
                calls += "clear:$token"
                ClearIfTokenMatchesResult.CLEARED
            },
        )

        assertEquals(
            DeviceRevokeResolution.DEVICE_CLEARED,
            result,
        )
        assertEquals(
            listOf("revoke", "clear:old-token"),
            calls,
        )
    }

    @Test
    fun `撤销补偿网络失败五百和裸401时保留 token 和可重试状态`() {
        for (error in listOf(
            DialerApiException(
                message = "无法连接外呼服务",
                retryable = true,
            ),
            DialerApiException(
                message = "服务端错误",
                statusCode = 500,
            ),
            DialerApiException(
                message = "未授权",
                statusCode = 401,
                errorCode = "UNAUTHORIZED",
            ),
        )) {
            var cleared = false
            val result = compensateInvalidDevice(
                credentials = credentials,
                revoke = { throw error },
                clearIfTokenMatches = {
                    cleared = true
                    ClearIfTokenMatchesResult.CLEARED
                },
            )

            assertEquals(
                DeviceRevokeResolution.REVOKE_PENDING,
                result,
            )
            assertFalse(cleared)
        }
    }

    @Test
    fun `实际已撤销时 revoke 再次返回 INVALID_DEVICE 后清理`() {
        var cleared = false
        val result = compensateInvalidDevice(
            credentials = credentials,
            revoke = {
                throw DialerApiException(
                    message = "设备已撤销",
                    statusCode = 401,
                    errorCode = "INVALID_DEVICE",
                )
            },
            clearIfTokenMatches = {
                cleared = true
                ClearIfTokenMatchesResult.CLEARED
            },
        )

        assertEquals(
            DeviceRevokeResolution.DEVICE_CLEARED,
            result,
        )
        assertTrue(cleared)
    }

    @Test
    fun `新 token 已替换时旧回调不清理`() {
        val result = compensateInvalidDevice(
            credentials = credentials,
            revoke = {},
            clearIfTokenMatches = {
                ClearIfTokenMatchesResult.TOKEN_MISMATCH
            },
        )

        assertEquals(
            DeviceRevokeResolution.IGNORE_STALE_REQUEST,
            result,
        )
    }

    @Test
    fun `配对存储预检失败时绝不调用服务端配对`() {
        var serverPairCalled = false

        assertThrows(DialerSecureStoreException::class.java) {
            pairAfterStoragePreflight(
                storagePreflight = {
                    throw DialerSecureStoreException(
                        DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                        "probe failed",
                    )
                },
                pairRequest = {
                    serverPairCalled = true
                    PairResult(credentials, "销售手机")
                },
            )
        }
        assertFalse(serverPairCalled)
    }

    @Test
    fun `服务端配对后保存失败且撤销成功时返回安全错误`() {
        var revokeCalls = 0
        val failure = savePairingOrCompensate(
            credentials = credentials,
            save = {
                throw DialerSecureStoreException(
                    DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                    "save failed",
                )
            },
            revoke = { revokeCalls += 1 },
            maxAttempts = 3,
            sleep = {},
        )

        assertNotNull(failure)
        assertEquals(
            DialErrorPolicy.PAIRING_LOCAL_STORAGE_FAILED,
            failure!!.errorCode,
        )
        assertFalse(failure.retryable)
        assertEquals(1, revokeCalls)
        assertNull(DialerPairingCompensationState.snapshot())
    }

    @Test
    fun `保存失败且撤销持续失败时记录可诊断 pending`() {
        val delays = mutableListOf<Long>()
        val failure = savePairingOrCompensate(
            credentials = credentials,
            save = {
                throw DialerSecureStoreException(
                    DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                    "save failed",
                )
            },
            revoke = {
                throw DialerApiException(
                    message = "服务不可用",
                    statusCode = 503,
                    retryable = true,
                )
            },
            maxAttempts = 3,
            sleep = { delays += it },
        )

        assertNotNull(failure)
        assertEquals(
            DialErrorPolicy
                .PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING,
            failure!!.errorCode,
        )
        assertTrue(failure.retryable)
        assertEquals(listOf(100L, 250L), delays)
        assertEquals(
            DialErrorPolicy
                .PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING,
            DialerPairingCompensationState.snapshot()?.errorCode,
        )
        assertEquals(
            "device-a",
            DialerPairingCompensationState.snapshot()?.deviceId,
        )
    }

    @Test
    fun `保存失败但撤销返回 INVALID_DEVICE 时按已撤销处理`() {
        val failure = savePairingOrCompensate(
            credentials = credentials,
            save = {
                throw DialerSecureStoreException(
                    DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                    "save failed",
                )
            },
            revoke = {
                throw DialerApiException(
                    message = "设备已撤销",
                    statusCode = 401,
                    errorCode = "INVALID_DEVICE",
                )
            },
            maxAttempts = 3,
            sleep = {},
        )

        assertNotNull(failure)
        assertEquals(
            DialErrorPolicy.PAIRING_LOCAL_STORAGE_FAILED,
            failure!!.errorCode,
        )
        assertNull(DialerPairingCompensationState.snapshot())
    }

    @Test
    fun `保存成功时不触发撤销补偿`() {
        var revokeCalls = 0
        val failure = savePairingOrCompensate(
            credentials = credentials,
            save = {},
            revoke = { revokeCalls += 1 },
            maxAttempts = 3,
            sleep = {},
        )

        assertNull(failure)
        assertEquals(0, revokeCalls)
        assertNull(DialerPairingCompensationState.snapshot())
    }
}
