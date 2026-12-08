package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertThrows
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject

class DialerApiTest {
    companion object {
        private const val FINGERPRINT_HASH =
            "2dd51c29a6d006de16016c4c4c464d787bdf12995636e61d9d54f514efc17cf7"
    }

    @Test
    fun `只接受不含敏感组件的 HTTPS 服务地址`() {
        DialerApi("https://crm.example.com")
        DialerApi("https://crm.example.com/lawlink")

        for (invalid in listOf(
            "http://crm.example.com",
            "https://user:pass@crm.example.com",
            "https://crm.example.com/?token=secret",
            "https://crm.example.com/#fragment",
            "https://crm.example.com/../admin",
        )) {
            assertThrows(IllegalArgumentException::class.java) {
                DialerApi(invalid)
            }
        }
    }

    @Test
    fun `空响应和畸形命令按协议错误失败关闭`() {
        assertNull(parseDialCommandResponse("null"))
        for (invalid in listOf(
            "",
            "{}",
            """{"command":[]}""",
            """{"command":{"id":"c1","phone":"13800000001","status":"UNKNOWN"}}""",
        )) {
            assertThrows(DialerApiException::class.java) {
                parseDialCommandResponse(invalid)
            }
        }
    }

    @Test
    fun `解析服务端有效拨号指令`() {
        val command = parseDialCommandResponse(
            """
            {
              "command": {
                "id": "c1",
                "clientName": "客户",
                "phone": "13800000001",
                "phoneLast4": "0001",
                "legalRepresentative": "张三",
                "status": "DIALING",
                "expiresAt": "2026-12-07T03:00:30.000Z",
                "dialingAt": "2026-12-07T03:00:00.000Z"
              }
            }
            """.trimIndent(),
        )

        assertEquals("c1", command?.id)
        assertEquals("DIALING", command?.status)
        assertEquals("13800000001", command?.phone)
        assertEquals("张三", command?.legalRepresentative)
    }

    @Test
    fun `法定代表人字段缺失时按 null 解析`() {
        val command = parseDialCommandResponse(
            """
            {
              "command": {
                "id": "c1",
                "clientName": "客户",
                "phone": "13800000001",
                "phoneLast4": "0001",
                "status": "DIALING",
                "expiresAt": "2026-12-07T03:00:30.000Z"
              }
            }
            """.trimIndent(),
        )

        assertNull(command?.legalRepresentative)
    }

    @Test
    fun `配对请求体必须包含小写六十四位设备指纹`() {
        val body = buildPairRequestBody(
            code = "ABCD2345",
            deviceName = "销售手机",
            appVersion = "1.3",
            fingerprintHash = FINGERPRINT_HASH,
        )

        assertEquals(
            FINGERPRINT_HASH,
            body.getString("fingerprintHash"),
        )
        assertTrue(
            body.getString("fingerprintHash")
                .matches(Regex("^[0-9a-f]{64}$")),
        )
    }

    @Test
    fun `配对响应只解析安全账号名称和必要设备字段`() {
        val result = parsePairResponse(
            response = JSONObject()
                .put("token", "device-token")
                .put("accountName", "王律师")
                .put(
                    "device",
                    JSONObject()
                        .put("id", "device-a")
                        .put("name", "Xiaomi 14 · Android 14"),
                ),
            serverUrl = "https://crm.example.com",
            fallbackDeviceName = "备用设备名",
        )

        assertEquals("device-a", result.credentials.deviceId)
        assertEquals("王律师", result.accountName)
        assertEquals(
            "Xiaomi 14 · Android 14",
            result.deviceName,
        )
        assertFalse(result.toString().contains("email"))
    }

    @Test
    fun `非法设备指纹在发送请求前失败关闭`() {
        assertThrows(DialerApiException::class.java) {
            buildPairRequestBody(
                code = "ABCD2345",
                deviceName = "销售手机",
                appVersion = "1.3",
                fingerprintHash = "A".repeat(64),
            )
        }
    }

    @Test
    fun `服务端错误响应保留 errorCode 和 retryable`() {
        val error = parseDialerApiResponseError(
            statusCode = 503,
            payload = """
                {
                  "error": "SERVICE_BUSY",
                  "message": "外呼服务繁忙，请稍后重试",
                  "retryable": true
                }
            """.trimIndent(),
            retryAfterMillis = 1_000,
        )

        assertEquals(503, error.statusCode)
        assertEquals("SERVICE_BUSY", error.errorCode)
        assertEquals("外呼服务繁忙，请稍后重试", error.message)
        assertTrue(error.retryable)
        assertEquals(1_000L, error.retryAfterMillis)
    }

    @Test
    fun `设备撤销请求使用 bearer 和新空 JSON 接口`() {
        val credentials = DeviceCredentials(
            serverUrl = "https://crm.example.com",
            deviceId = "device-a",
            token = "device-secret-token",
        )

        val request = buildRevokeRequestSpec(credentials)

        assertEquals("POST", request.method)
        assertEquals("/api/dialer/device/revoke", request.path)
        assertEquals(
            "Bearer device-secret-token",
            request.authorizationHeader,
        )
        assertEquals("{}", request.body)
        assertFalse(request.path.contains(credentials.deviceId))
    }

    @Test
    fun `会话状态请求仅用设备 token 查询当前会话`() {
        val credentials = DeviceCredentials(
            serverUrl = "https://crm.example.com",
            deviceId = "device-a",
            token = "device-secret-token",
        )

        val request = buildSessionStatusRequestSpec(credentials)

        assertEquals("GET", request.method)
        assertEquals("/api/dialer/session/status", request.path)
        assertNull(request.body)
        assertEquals(
            "Bearer device-secret-token",
            request.authorizationHeader,
        )
        assertFalse(request.path.contains("userId"))
        assertFalse(request.path.contains("deviceId"))
        assertFalse(request.path.contains("sessionId"))
    }

    @Test
    fun `暂停和继续请求只发送 action 与设备 token`() {
        val credentials = DeviceCredentials(
            serverUrl = "https://crm.example.com",
            deviceId = "device-a",
            token = "device-secret-token",
        )

        for ((action, expected) in listOf(
            DialSessionControlAction.PAUSE to "pause",
            DialSessionControlAction.RESUME to "resume",
        )) {
            val request = buildSessionControlRequestSpec(
                credentials,
                action,
            )
            val body = JSONObject(request.body.orEmpty())

            assertEquals("POST", request.method)
            assertEquals("/api/dialer/session/control", request.path)
            assertEquals(expected, body.getString("action"))
            assertEquals(1, body.length())
            assertEquals(
                "Bearer device-secret-token",
                request.authorizationHeader,
            )
            assertFalse(body.has("deviceId"))
            assertFalse(body.has("userId"))
            assertFalse(body.has("sessionId"))
        }
    }

    @Test
    fun `解析会话状态响应并贯通 deviceOnline`() {
        val offline = parseDialSessionStatusResponse(
            """
            {
              "session": null,
              "deviceOnline": false
            }
            """.trimIndent(),
        )

        assertNull(offline.session)
        assertFalse(offline.deviceOnline)

        val paused = parseDialSessionStatusResponse(
            """
            {
              "session": {
                "status": "PAUSED_WECHAT",
                "pauseReason": "WECHAT_CONNECTED",
                "currentCommandId": "command-1"
              },
              "deviceOnline": true
            }
            """.trimIndent(),
        )

        assertEquals("PAUSED_WECHAT", paused.session?.status)
        assertEquals("WECHAT_CONNECTED", paused.session?.pauseReason)
        assertEquals("command-1", paused.session?.currentCommandId)
        assertTrue(paused.deviceOnline)

        assertThrows(DialerApiException::class.java) {
            parseDialSessionStatusResponse("""{"session":null}""")
        }
    }

    @Test
    fun `控制响应仍解析 session 且无设备在线字段要求`() {
        assertNull(
            parseDialSessionResponse("""{"session":null}"""),
        )
        val active = parseDialSessionResponse(
            """
            {
              "session": {
                "status": "ACTIVE",
                "pauseReason": null,
                "currentCommandId": null
              }
            }
            """.trimIndent(),
        )

        assertEquals("ACTIVE", active?.status)
    }

    @Test
    fun `解绑网络失败和五百错误保留本地凭证并返回可重试`() {
        for (error in listOf(
            DialerApiException(
                message = "无法连接外呼服务",
                retryable = true,
            ),
            DialerApiException(
                message = "外呼服务暂时不可用",
                statusCode = 500,
                errorCode = "INTERNAL_ERROR",
            ),
        )) {
            val calls = mutableListOf<String>()
            val failure = revokeThenClearPairing(
                credentials = DeviceCredentials(
                    "https://crm.example.com",
                    "device-a",
                    "device-secret-token",
                ),
                revoke = {
                    calls += "revoke"
                    throw error
                },
                stopServiceAndWait = {
                    calls += "stop"
                    true
                },
                clearLocal = { calls += "clear" },
                releasePairing = { calls += "release" },
            )

            assertNotNull(failure)
            assertTrue(failure!!.retryable)
            assertEquals(listOf("revoke", "release"), calls)
        }
    }

    @Test
    fun `服务端明确 INVALID_DEVICE 时允许清理本地并停止服务`() {
        val calls = mutableListOf<String>()
        val failure = revokeThenClearPairing(
            credentials = DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "device-secret-token",
            ),
            revoke = {
                calls += "revoke"
                throw DialerApiException(
                    message = "设备凭证无效或已撤销",
                    statusCode = 401,
                    errorCode = "INVALID_DEVICE",
                )
            },
            stopServiceAndWait = {
                calls += "stop"
                true
            },
            clearLocal = { calls += "clear" },
            releasePairing = { calls += "release" },
        )

        assertNull(failure)
        assertEquals(
            listOf("revoke", "stop", "clear", "release"),
            calls,
        )
    }

    @Test
    fun `解绑成功时服务确认停止后才清理并释放配对门`() {
        val calls = mutableListOf<String>()
        val failure = revokeThenClearPairing(
            credentials = DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "device-secret-token",
            ),
            revoke = { calls += "revoke" },
            stopServiceAndWait = {
                calls += "stop"
                true
            },
            clearLocal = { calls += "clear" },
            releasePairing = { calls += "release" },
        )

        assertNull(failure)
        assertEquals(
            listOf("revoke", "stop", "clear", "release"),
            calls,
        )
    }

    @Test
    fun `裸 401 和 403 返回认证配置错误且保留凭证和运行服务`() {
        for (status in listOf(401, 403)) {
            val calls = mutableListOf<String>()
            val failure = revokeThenClearPairing(
                credentials = DeviceCredentials(
                    "https://crm.example.com",
                    "device-a",
                    "device-secret-token",
                ),
                revoke = {
                    calls += "revoke"
                    throw DialerApiException(
                        message = "服务端认证配置异常",
                        statusCode = status,
                    )
                },
                stopServiceAndWait = {
                    calls += "stop"
                    true
                },
                clearLocal = { calls += "clear" },
                releasePairing = { calls += "release" },
            )

            assertNotNull(failure)
            assertEquals(
                DialErrorPolicy.AUTH_CONFIGURATION_ERROR,
                failure!!.errorCode,
            )
            assertFalse(failure.retryable)
            assertEquals(listOf("revoke", "release"), calls)
        }
    }

    @Test
    fun `服务未在时限内停止时不清理凭证且不释放配对门`() {
        val calls = mutableListOf<String>()
        val failure = revokeThenClearPairing(
            credentials = DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "device-secret-token",
            ),
            revoke = { calls += "revoke" },
            stopServiceAndWait = {
                calls += "stop"
                false
            },
            clearLocal = { calls += "clear" },
            releasePairing = { calls += "release" },
        )

        assertNotNull(failure)
        assertEquals(
            DialErrorPolicy.REVOKE_SERVICE_STOP_TIMEOUT,
            failure!!.errorCode,
        )
        assertEquals(listOf("revoke", "stop"), calls)
    }

    @Test
    fun `清理提交失败返回本地状态不可用且不释放配对门`() {
        val calls = mutableListOf<String>()
        val failure = revokeThenClearPairing(
            credentials = DeviceCredentials(
                "https://crm.example.com",
                "device-a",
                "device-secret-token",
            ),
            revoke = { calls += "revoke" },
            stopServiceAndWait = {
                calls += "stop"
                true
            },
            clearLocal = {
                calls += "clear"
                throw DialerSecureStoreException(
                    DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                    "clear failed",
                )
            },
            releasePairing = { calls += "release" },
        )

        assertNotNull(failure)
        assertEquals(
            DialErrorPolicy.REVOKE_LOCAL_STATE_UNAVAILABLE,
            failure!!.errorCode,
        )
        assertEquals(listOf("revoke", "stop", "clear"), calls)
    }

    @Test
    fun `旧请求的 401 不能清除新配对 token`() {
        val backend = InMemoryDialerSecureStoreBackend()
        val store = DialerSecureStore(backend)
        val oldCredentials = DeviceCredentials(
            "https://crm.example.com",
            "device-old",
            "old-token",
        )
        store.save(oldCredentials)
        val gate = DialerPairingGate()
        gate.blockForUnbind()
        assertNull(
            revokeThenClearPairing(
                credentials = oldCredentials,
                revoke = {},
                stopServiceAndWait = { true },
                clearLocal = { store.clear() },
                releasePairing = { gate.releaseAfterUnbind() },
            ),
        )
        store.save(
            oldCredentials.copy(
                deviceId = "device-new",
                token = "new-token",
            ),
        )

        assertEquals(
            ClearIfTokenMatchesResult.TOKEN_MISMATCH,
            store.clearIfTokenMatches(oldCredentials.token),
        )
        assertEquals("new-token", store.load()?.token)
        assertFalse(gate.isBlocked())
    }

    @Test
    fun `服务停止等待有界且停止后立即返回`() {
        var now = 0L
        assertTrue(
            awaitServiceStopped(
                timeoutMillis = 2_500L,
                pollMillis = 50L,
                nowMillis = { now },
                sleep = { now += it },
                isServiceActive = { now < 1_500L },
            ),
        )

        now = 0L
        assertFalse(
            awaitServiceStopped(
                timeoutMillis = 2_500L,
                pollMillis = 50L,
                nowMillis = { now },
                sleep = { now += it },
                isServiceActive = { true },
            ),
        )
        assertTrue(now >= 2_500L)
    }

    @Test
    fun `解绑门或旧服务仍活动时拒绝新配对`() {
        val gate = DialerPairingGate()
        assertNull(pairingStartFailure(gate, serviceActive = false))

        gate.blockForUnbind()
        assertEquals(
            DialErrorPolicy.PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED,
            pairingStartFailure(gate, serviceActive = false)
                ?.errorCode,
        )

        gate.releaseAfterUnbind()
        assertEquals(
            DialErrorPolicy.PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED,
            pairingStartFailure(gate, serviceActive = true)
                ?.errorCode,
        )
    }

    @Test
    fun `设备凭证日志不泄露 token`() {
        val rendered = DeviceCredentials(
            serverUrl = "https://crm.example.com",
            deviceId = "device-a",
            token = "secret-token",
        ).toString()

        assertFalse(rendered.contains("secret-token"))
        assertTrue(rendered.contains("token=***"))
    }

    @Test
    fun `解绑读取本地状态异常映射为稳定错误码`() {
        val failure = clearPairingFailureFrom(
            DialerSecureStoreException(
                DialErrorPolicy.LOCAL_STATE_UNAVAILABLE,
                "keystore unavailable",
            ),
        )

        assertEquals(
            DialErrorPolicy.REVOKE_LOCAL_STATE_UNAVAILABLE,
            failure.errorCode,
        )
        assertFalse(failure.retryable)
    }
}
