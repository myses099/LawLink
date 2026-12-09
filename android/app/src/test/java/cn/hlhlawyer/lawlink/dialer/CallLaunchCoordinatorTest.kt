package cn.hlhlawyer.lawlink.dialer

import android.content.ComponentName
import android.telecom.PhoneAccountHandle
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.UUID
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
class CallLaunchCoordinatorTest {
    private val commandIds = mutableListOf<String>()
    private val phoneAccountHandle = PhoneAccountHandle(
        ComponentName("cn.hlhlawyer.lawlink", "TestDialer"),
        "test-account",
    )

    @After
    fun clearCoordinator() {
        commandIds.forEach(CallLaunchCoordinator::clear)
    }

    private fun prepare(): PendingCallLaunch {
        val commandId = "command-${UUID.randomUUID()}"
        commandIds += commandId
        CallLaunchCoordinator.prepare(
            commandId = commandId,
            phone = "13800000001",
            phoneAccountHandle = phoneAccountHandle,
        )
        return CallLaunchCoordinator.claim(commandId)
            ?: error("claim failed")
    }

    @Test
    fun `claim 后超时失效则 commit false 且不拨号`() {
        val prepared = CallLaunchCoordinator.prepare(
            commandId = "command-timeout-invalidates",
            phone = "13800000001",
            phoneAccountHandle = phoneAccountHandle,
        )
        commandIds += prepared.commandId
        assertEquals(
            CallLaunchState.PREPARED,
            CallLaunchCoordinator.currentState(
                prepared.commandId,
                prepared.token,
            ),
        )
        val claimed = CallLaunchCoordinator.claim(prepared.commandId)
        assertNotNull(claimed)
        assertEquals(
            CallLaunchState.CLAIMED,
            CallLaunchCoordinator.currentState(
                claimed!!.commandId,
                claimed.token,
            ),
        )

        assertEquals(
            CallLaunchInvalidation.INVALIDATED,
            CallLaunchCoordinator.invalidateIfUncommitted(
                claimed.commandId,
                claimed.token,
            ),
        )

        val actionCalls = AtomicInteger(0)
        if (
            CallLaunchCoordinator.tryCommitDispatch(
                claimed.commandId,
                claimed.token,
            )
        ) {
            if (
                CallLaunchCoordinator.tryBeginActionCall(
                    claimed.commandId,
                    claimed.token,
                )
            ) {
                actionCalls.incrementAndGet()
            }
        }
        assertEquals(0, actionCalls.get())
    }

    @Test
    fun `commit 后超时不失效且只允许一次实际拨号`() {
        val claimed = prepare()
        assertTrue(
            CallLaunchCoordinator.tryCommitDispatch(
                claimed.commandId,
                claimed.token,
            ),
        )
        assertEquals(
            CallLaunchInvalidation.COMMITTED,
            CallLaunchCoordinator.invalidateIfUncommitted(
                claimed.commandId,
                claimed.token,
            ),
        )

        val actionCalls = AtomicInteger(0)
        if (
            CallLaunchCoordinator.tryBeginActionCall(
                claimed.commandId,
                claimed.token,
            )
        ) {
            actionCalls.incrementAndGet()
        }
        assertFalse(
            CallLaunchCoordinator.tryBeginActionCall(
                claimed.commandId,
                claimed.token,
            ),
        )
        assertEquals(1, actionCalls.get())
        assertEquals(
            CallLaunchInvalidation.ACTION_STARTING,
            CallLaunchCoordinator.invalidateIfUncommitted(
                claimed.commandId,
                claimed.token,
            ),
        )
    }

    @Test
    fun `commit 与 timeout 并发只有一个成功分支`() {
        repeat(32) {
            val claimed = prepare()
            val barrier = CyclicBarrier(2)
            val committed = AtomicReference(false)
            val invalidated = AtomicReference<CallLaunchInvalidation?>()
            val executor = Executors.newFixedThreadPool(2)
            try {
                val commitFuture = executor.submit {
                    barrier.await(5, TimeUnit.SECONDS)
                    committed.set(
                        CallLaunchCoordinator.tryCommitDispatch(
                            claimed.commandId,
                            claimed.token,
                        ),
                    )
                }
                val timeoutFuture = executor.submit {
                    barrier.await(5, TimeUnit.SECONDS)
                    invalidated.set(
                        CallLaunchCoordinator.invalidateIfUncommitted(
                            claimed.commandId,
                            claimed.token,
                        ),
                    )
                }
                commitFuture.get(5, TimeUnit.SECONDS)
                timeoutFuture.get(5, TimeUnit.SECONDS)
            } finally {
                executor.shutdownNow()
            }

            if (committed.get()) {
                assertEquals(
                    CallLaunchInvalidation.COMMITTED,
                    invalidated.get(),
                )
            } else {
                assertEquals(
                    CallLaunchInvalidation.INVALIDATED,
                    invalidated.get(),
                )
            }
        }
    }

    @Test
    fun `stale token 或 command 不能 commit`() {
        val claimed = prepare()

        assertFalse(
            CallLaunchCoordinator.tryCommitDispatch(
                claimed.commandId,
                "stale-token",
            ),
        )
        assertFalse(
            CallLaunchCoordinator.tryCommitDispatch(
                "stale-command",
                claimed.token,
            ),
        )
        assertTrue(
            CallLaunchCoordinator.tryCommitDispatch(
                claimed.commandId,
                claimed.token,
            ),
        )
    }

    @Test
    fun `失败记录后不能提交或拨号`() {
        val claimed = prepare()

        CallLaunchCoordinator.reportFailure(
            commandId = claimed.commandId,
            token = claimed.token,
            errorCode = CallSetupErrorCodes.LINE_BUSY,
            message = "busy",
        )

        assertFalse(
            CallLaunchCoordinator.tryCommitDispatch(
                claimed.commandId,
                claimed.token,
            ),
        )
        assertFalse(
            CallLaunchCoordinator.tryBeginActionCall(
                claimed.commandId,
                claimed.token,
            ),
        )
    }

    @Test
    fun `marker 失败发生在 commit 后时撤销拨号权`() {
        val claimed = prepare()
        assertTrue(
            CallLaunchCoordinator.tryCommitDispatch(
                claimed.commandId,
                claimed.token,
            ),
        )

        CallLaunchCoordinator.reportFailure(
            commandId = claimed.commandId,
            token = claimed.token,
            errorCode =
                CallSetupErrorCodes.CALL_DISPATCH_UNCERTAIN,
            message = "marker failed",
        )

        assertFalse(
            CallLaunchCoordinator.tryBeginActionCall(
                claimed.commandId,
                claimed.token,
            ),
        )
    }

    @Test
    fun `失败中止与实际拨号并发时仅一方成功`() {
        repeat(32) {
            val claimed = prepare()
            assertTrue(
                CallLaunchCoordinator.tryCommitDispatch(
                    claimed.commandId,
                    claimed.token,
                ),
            )
            val barrier = CyclicBarrier(2)
            val aborted = AtomicReference(false)
            val actionStarted = AtomicReference(false)
            val executor = Executors.newFixedThreadPool(2)
            try {
                val abortFuture = executor.submit {
                    barrier.await(5, TimeUnit.SECONDS)
                    aborted.set(
                        CallLaunchCoordinator
                            .abortBeforeAction(
                                claimed.commandId,
                                claimed.token,
                            ),
                    )
                }
                val actionFuture = executor.submit {
                    barrier.await(5, TimeUnit.SECONDS)
                    actionStarted.set(
                        CallLaunchCoordinator.tryBeginActionCall(
                            claimed.commandId,
                            claimed.token,
                        ),
                    )
                }
                abortFuture.get(5, TimeUnit.SECONDS)
                actionFuture.get(5, TimeUnit.SECONDS)
            } finally {
                executor.shutdownNow()
            }

            assertTrue(aborted.get() != actionStarted.get())
        }
    }
}
