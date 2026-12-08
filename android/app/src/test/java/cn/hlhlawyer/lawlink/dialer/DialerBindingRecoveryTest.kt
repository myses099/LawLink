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

    @Test
    fun `pending 快照只含安全字段和可重试标记`() {
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 3,
        )

        val snapshot = DialerPairingCompensationState.snapshot()
        assertNotNull(snapshot)
        assertTrue(snapshot?.retryable == true)
        assertFalse(snapshot.toString().contains("old-token"))

        val statusData = pendingRevocationStatusData(snapshot!!)
        assertTrue(statusData.getBoolean("retryable"))
        assertFalse(statusData.has("serverUrl"))
        assertFalse(statusData.has("deviceId"))
        assertFalse(statusData.has("token"))
        assertFalse(statusData.toString().contains("old-token"))
        assertFalse(statusData.toString().contains("device-a"))
    }

    @Test
    fun `pending 重试遇到网络失败五百和裸401时保持门锁`() {
        for (error in listOf(
            DialerApiException(
                message = "网络失败",
                retryable = true,
            ),
            DialerApiException(
                message = "服务不可用",
                statusCode = 503,
                retryable = true,
            ),
            DialerApiException(
                message = "未授权",
                statusCode = 401,
                errorCode = "UNAUTHORIZED",
            ),
        )) {
            DialerPairingCompensationState.clear()
            val gate = DialerPairingGate()
            gate.blockForUnbind()
            DialerPairingCompensationState.recordPending(
                credentials = credentials,
                attempts = 3,
            )

            val result = retryPendingDeviceRevocation(
                gate = gate,
                revoke = { throw error },
                clearIfTokenMatches = {
                    ClearIfTokenMatchesResult.CLEARED
                },
            )

            assertEquals(
                PendingRevocationRetryStatus.PENDING,
                result.status,
            )
            assertEquals(
                DialErrorPolicy.PENDING_DEVICE_REVOCATION,
                result.errorCode,
            )
            assertTrue(gate.isBlocked())
            assertNotNull(DialerPairingCompensationState.snapshot())
            assertEquals(
                4,
                DialerPairingCompensationState.snapshot()?.attempts,
            )
        }
    }

    @Test
    fun `pending 重试成功清理匹配残留并释放配对门`() {
        val gate = DialerPairingGate()
        gate.blockForUnbind()
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 3,
        )
        var clearedToken: String? = null

        val result = retryPendingDeviceRevocation(
            gate = gate,
            revoke = {},
            clearIfTokenMatches = {
                clearedToken = it
                ClearIfTokenMatchesResult.CLEARED
            },
        )

        assertEquals(
            PendingRevocationRetryStatus.RESOLVED,
            result.status,
        )
        assertEquals("old-token", clearedToken)
        assertNull(DialerPairingCompensationState.snapshot())
        assertFalse(gate.isBlocked())
    }

    @Test
    fun `pending 重试服务器成功后本地清理异常仍保持门锁`() {
        val gate = DialerPairingGate()
        gate.blockForUnbind()
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 3,
        )

        val result = retryPendingDeviceRevocation(
            gate = gate,
            revoke = {},
            clearIfTokenMatches = {
                throw DialerSecureStoreException(
                    DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                    "clear failed",
                )
            },
        )

        assertEquals(
            PendingRevocationRetryStatus.PENDING,
            result.status,
        )
        assertEquals(
            DialErrorPolicy.PENDING_DEVICE_REVOCATION,
            result.errorCode,
        )
        assertEquals(
            DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
            result.localErrorCode,
        )
        assertTrue(result.retryable)
        assertNotNull(DialerPairingCompensationState.snapshot())
        assertTrue(gate.isBlocked())
    }

    @Test
    fun `pending 重试收到 INVALID_DEVICE 时也按解决处理`() {
        val gate = DialerPairingGate()
        gate.blockForUnbind()
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 3,
        )

        val result = retryPendingDeviceRevocation(
            gate = gate,
            revoke = {
                throw DialerApiException(
                    message = "设备已撤销",
                    statusCode = 401,
                    errorCode = "INVALID_DEVICE",
                )
            },
            clearIfTokenMatches = {
                ClearIfTokenMatchesResult.CLEARED
            },
        )

        assertEquals(
            PendingRevocationRetryStatus.RESOLVED,
            result.status,
        )
        assertNull(DialerPairingCompensationState.snapshot())
        assertFalse(gate.isBlocked())
    }

    @Test
    fun `pending 重试时新 token 已替换则不清新凭证`() {
        val gate = DialerPairingGate()
        gate.blockForUnbind()
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 3,
        )

        val result = retryPendingDeviceRevocation(
            gate = gate,
            revoke = {},
            clearIfTokenMatches = {
                ClearIfTokenMatchesResult.TOKEN_MISMATCH
            },
        )

        assertEquals(
            PendingRevocationRetryStatus.RESOLVED,
            result.status,
        )
        assertNull(DialerPairingCompensationState.snapshot())
        assertFalse(gate.isBlocked())
    }

    @Test
    fun `pending 时 clearPairing 返回稳定错误但不泄露设备编号`() {
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 3,
        )

        val failure = pendingClearPairingFailure()

        assertNotNull(failure)
        assertEquals(
            DialErrorPolicy.PENDING_DEVICE_REVOCATION,
            failure!!.errorCode,
        )
        assertFalse(failure.retryable)
        val data = pairingFailureData(failure)
        assertFalse(data.has("deviceId"))
        assertFalse(data.toString().contains("device-a"))
    }

    @Test
    fun `pending 时重新配对和启动均被门禁阻止`() {
        val gate = DialerPairingGate()
        gate.blockForUnbind()
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 3,
        )

        assertEquals(
            DialErrorPolicy.PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED,
            pairingStartFailure(gate, serviceActive = false)
                ?.errorCode,
        )
    }

    @Test
    fun `状态序列化不暴露服务器设备标识或 token`() {
        DialerPairingCompensationState.recordPending(
            credentials = credentials,
            attempts = 4,
        )
        val statusData = buildDialerStatusData(
            DialerStatusDataInput(
                localStateAvailable = true,
                localStateErrorCode = null,
                paired = true,
                accountName = "王律师",
                serviceRunning = false,
                permissionsGranted = true,
                callLogGranted = true,
                backgroundDialGranted = true,
                backgroundActivityGranted = true,
                pendingDeviceRevocation =
                    DialerPairingCompensationState.snapshot(),
            ),
        )

        assertFalse(statusData.has("serverUrl"))
        assertFalse(statusData.has("deviceId"))
        assertFalse(statusData.has("token"))
        assertEquals("王律师", statusData.getString("accountName"))
        val pending = statusData.getJSONObject(
            "pendingDeviceRevocation",
        )
        assertFalse(pending.has("serverUrl"))
        assertFalse(pending.has("deviceId"))
        assertFalse(pending.has("token"))
        assertTrue(pending.getBoolean("retryable"))
        assertEquals(4, pending.getInt("attempts"))
    }
}
