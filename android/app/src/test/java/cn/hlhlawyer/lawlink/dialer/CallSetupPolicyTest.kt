package cn.hlhlawyer.lawlink.dialer

import android.app.NotificationManager
import android.content.ActivityNotFoundException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CallSetupPolicyTest {
    @Test
    fun `没有默认呼出账户时失败`() {
        assertEquals(
            CallSetupFailure(
                errorCode = "DEFAULT_CALL_ACCOUNT_REQUIRED",
                message =
                    "未设置默认拨号卡，请先在系统电话中设置默认 SIM",
            ),
            DefaultCallAccountPolicy.failure(
                hasDefaultOutgoingAccount = false,
            ),
        )
        assertNull(
            DefaultCallAccountPolicy.failure(
                hasDefaultOutgoingAccount = true,
            ),
        )
    }

    @Test
    fun `Activity 启动异常按权限和电话应用分类`() {
        assertEquals(
            "CALL_PERMISSION_REQUIRED",
            CallLaunchExceptionPolicy.classify(
                SecurityException("denied"),
            ).errorCode,
        )
        assertEquals(
            "NO_DIALER_HANDLER",
            CallLaunchExceptionPolicy.classify(
                ActivityNotFoundException("missing"),
            ).errorCode,
        )
        assertEquals(
            "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
            CallLaunchExceptionPolicy.classify(
                IllegalStateException("unknown"),
            ).errorCode,
        )
    }

    @Test
    fun `全屏通知 preflight 拒绝通知、渠道和全屏权限缺失`() {
        assertEquals(
            "FULL_SCREEN_INTENT_PERMISSION_REQUIRED",
            NotificationPreflightPolicy.evaluate(
                postNotificationsGranted = false,
                notificationsEnabled = true,
                channelPresent = true,
                channelImportance =
                    NotificationManager.IMPORTANCE_HIGH,
                fullScreenIntentAllowed = true,
            )?.errorCode,
        )
        assertEquals(
            "FULL_SCREEN_INTENT_PERMISSION_REQUIRED",
            NotificationPreflightPolicy.evaluate(
                postNotificationsGranted = true,
                notificationsEnabled = true,
                channelPresent = true,
                channelImportance =
                    NotificationManager.IMPORTANCE_DEFAULT,
                fullScreenIntentAllowed = true,
            )?.errorCode,
        )
        assertEquals(
            "FULL_SCREEN_INTENT_PERMISSION_REQUIRED",
            NotificationPreflightPolicy.evaluate(
                postNotificationsGranted = true,
                notificationsEnabled = true,
                channelPresent = true,
                channelImportance =
                    NotificationManager.IMPORTANCE_HIGH,
                fullScreenIntentAllowed = false,
            )?.errorCode,
        )
        assertNull(
            NotificationPreflightPolicy.evaluate(
                postNotificationsGranted = true,
                notificationsEnabled = true,
                channelPresent = true,
                channelImportance =
                    NotificationManager.IMPORTANCE_HIGH,
                fullScreenIntentAllowed = true,
            ),
        )
    }

    @Test
    fun `电话启动失败码全部触发 fencing`() {
        val fencingCodes = listOf(
            "SYSTEM_DIALER_NOT_OPENED",
            "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
            "LINE_BUSY",
            "DEFAULT_CALL_ACCOUNT_REQUIRED",
            "FULL_SCREEN_INTENT_PERMISSION_REQUIRED",
            "CALL_PERMISSION_REQUIRED",
            "NO_DIALER_HANDLER",
            "CALL_STATE_UNAVAILABLE",
            "CALL_DISPATCH_UNCERTAIN",
        )
        for (code in fencingCodes) {
            assertTrue(
                CallSetupFailurePolicy.isFencingFailure(code),
            )
        }
        assertFalse(
            CallSetupFailurePolicy.isFencingFailure("DIAL_FAILED"),
        )
    }
}
