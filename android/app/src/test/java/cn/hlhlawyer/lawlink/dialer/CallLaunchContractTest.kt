package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class CallLaunchContractTest {
    @Test
    fun `Manifest 声明全屏通知权限和锁屏拨号 Activity`() {
        val manifest = readMainFile("AndroidManifest.xml")

        assertTrue(
            manifest.contains(
                "android.permission.USE_FULL_SCREEN_INTENT",
            ),
        )
        assertTrue(manifest.contains("android:name=\".OutgoingCallActivity\""))
        assertTrue(manifest.contains("android:exported=\"false\""))
        assertTrue(manifest.contains("android:showWhenLocked=\"true\""))
        assertTrue(manifest.contains("android:turnScreenOn=\"true\""))
        assertTrue(manifest.contains("android:excludeFromRecents=\"true\""))
    }

    @Test
    fun `后台服务只发不可变全屏通知且不再直接拉起系统电话`() {
        val service = readMainFile(
            "java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt",
        )
        val setupPolicy = readMainFile(
            "java/cn/hlhlawyer/lawlink/dialer/CallSetupPolicy.kt",
        )
        val dispatchPolicy = readMainFile(
            "java/cn/hlhlawyer/lawlink/dialer/CallDispatchPolicy.kt",
        )

        assertTrue(
            service.contains(
                "Intent(this, OutgoingCallActivity::class.java)",
            ),
        )
        assertTrue(
            service.contains(
                "getDefaultOutgoingPhoneAccount(\"tel\")",
            ),
        )
        assertTrue(
            service.contains(
                "CallStartPolicy.evaluateInitial(",
            ),
        )
        assertTrue(service.contains("stopAfterCallSetupFailure()"))
        assertTrue(
            service.contains("awaitDispatchConfirmation("),
        )
        assertTrue(
            service.contains("dispatchMarkerStore.load()"),
        )
        val resumeDispatchedIndex = service.indexOf(
            "private fun resumeDispatchedCommand(",
        )
        val recoverExistingIndex = service.indexOf(
            "private fun recoverExistingCall(",
        )
        val monitorExistingIndex = service.indexOf(
            "private fun monitorCallAndComplete(",
        )
        assertTrue(resumeDispatchedIndex >= 0)
        assertTrue(recoverExistingIndex > resumeDispatchedIndex)
        assertTrue(monitorExistingIndex > recoverExistingIndex)
        val resumeDispatchedBlock = service.substring(
            resumeDispatchedIndex,
            recoverExistingIndex,
        )
        val recoverExistingBlock = service.substring(
            recoverExistingIndex,
            monitorExistingIndex,
        )
        assertTrue(
            resumeDispatchedBlock.contains(
                "failWhenDialerDoesNotOpen = true",
            ),
        )
        assertTrue(
            recoverExistingBlock.contains(
                "failWhenDialerDoesNotOpen = dispatchMarker != null",
            ),
        )
        val dispatchConfirmationIndex = service.indexOf(
            "dispatchMarkerStore.load()",
        )
        val recoveredDialingIndex = service.indexOf(
            "event = \"DIALING\"",
            dispatchConfirmationIndex,
        )
        assertTrue(dispatchConfirmationIndex >= 0)
        assertTrue(recoveredDialingIndex > dispatchConfirmationIndex)
        assertTrue(service.contains("PendingIntent.FLAG_IMMUTABLE"))
        assertTrue(service.contains("setFullScreenIntent("))
        assertTrue(setupPolicy.contains("IMPORTANCE_HIGH"))
        assertTrue(setupPolicy.contains("canUseFullScreenIntent()"))
        assertTrue(dispatchPolicy.contains("KEY_COMMAND_ID"))
        assertTrue(dispatchPolicy.contains("KEY_DISPATCHED_AT"))
        assertTrue(dispatchPolicy.contains("KEY_PHONE"))
        assertFalse(dispatchPolicy.contains("token"))
        assertTrue(
            service.contains(
                "CallSetupFailurePolicy.isFencingFailure",
            ),
        )
        val acknowledgeIndex =
            service.indexOf("api.acknowledge(credentials, command.id)")
        val initialIndex =
            service.indexOf("CallStartPolicy.evaluateInitial(")
        val notificationIndex = service.indexOf(
            "postOutgoingCallNotification(command)",
            initialIndex,
        )
        val awaitDispatchIndex = service.indexOf(
            "awaitDispatchConfirmation(",
            notificationIndex,
        )
        val dialingIndex = service.indexOf(
            "event = \"DIALING\"",
            awaitDispatchIndex,
        )
        assertTrue(acknowledgeIndex >= 0)
        assertTrue(initialIndex > acknowledgeIndex)
        assertTrue(notificationIndex > initialIndex)
        assertTrue(awaitDispatchIndex > notificationIndex)
        assertTrue(dialingIndex > awaitDispatchIndex)
        assertFalse(service.contains("Intent.ACTION_CALL"))
        assertFalse(service.contains("Uri.fromParts(\"tel\""))
    }

    @Test
    fun `前台 Activity 校验权限并拉起一次系统电话后立即结束`() {
        val activity = readMainFile(
            "java/cn/hlhlawyer/lawlink/dialer/OutgoingCallActivity.kt",
        )
        val setupPolicy = readMainFile(
            "java/cn/hlhlawyer/lawlink/dialer/CallSetupPolicy.kt",
        )

        assertTrue(activity.contains("Intent.ACTION_CALL"))
        assertTrue(
            activity.contains(
                "TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE",
            ),
        )
        assertTrue(activity.contains("Manifest.permission.CALL_PHONE"))
        assertTrue(
            activity.contains(
                "CallDispatchFencePolicy.evaluate(",
            ),
        )
        assertTrue(activity.contains("Settings.canDrawOverlays"))
        assertTrue(
            activity.contains(
                "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
            ),
        )
        assertTrue(activity.contains("CALL_PERMISSION_REQUIRED"))
        assertTrue(setupPolicy.contains("NO_DIALER_HANDLER"))
        val dispatchFenceIndex = activity.indexOf(
            "CallDispatchFencePolicy.evaluate(",
        )
        val startActivityIndex = activity.indexOf(
            "startActivity(",
            dispatchFenceIndex,
        )
        val markerSaveIndex = activity.indexOf(
            "dispatchMarkerStore.save(",
            startActivityIndex,
        )
        assertTrue(dispatchFenceIndex >= 0)
        assertTrue(startActivityIndex > dispatchFenceIndex)
        assertTrue(markerSaveIndex > startActivityIndex)
        assertTrue(activity.contains("finish()"))
    }

    private fun readMainFile(relativePath: String): String {
        val candidates = listOf(
            File("src/main/$relativePath"),
            File("android/app/src/main/$relativePath"),
        )
        return candidates
            .firstOrNull { it.isFile }
            ?.readText()
            ?: error("Missing Android source: $relativePath")
    }
}
