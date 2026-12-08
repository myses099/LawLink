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
        assertTrue(service.contains("PendingIntent.FLAG_IMMUTABLE"))
        assertTrue(service.contains("setFullScreenIntent("))
        assertTrue(setupPolicy.contains("IMPORTANCE_HIGH"))
        assertTrue(setupPolicy.contains("canUseFullScreenIntent()"))
        assertTrue(
            service.contains(
                "CallSetupFailurePolicy.isFencingFailure",
            ),
        )
        val acknowledgeIndex =
            service.indexOf("api.acknowledge(credentials, command.id)")
        val initialIndex =
            service.indexOf("CallStartPolicy.evaluateInitial(")
        val dialingIndex = service.indexOf(
            "event = \"DIALING\"",
            initialIndex,
        )
        val notificationIndex = service.indexOf(
            "postOutgoingCallNotification(command)",
            dialingIndex,
        )
        assertTrue(acknowledgeIndex >= 0)
        assertTrue(initialIndex > acknowledgeIndex)
        assertTrue(dialingIndex > initialIndex)
        assertTrue(notificationIndex > dialingIndex)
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
        assertTrue(activity.contains("Settings.canDrawOverlays"))
        assertTrue(
            activity.contains(
                "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
            ),
        )
        assertTrue(activity.contains("CALL_PERMISSION_REQUIRED"))
        assertTrue(setupPolicy.contains("NO_DIALER_HANDLER"))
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
