package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceIdentityTest {
    companion object {
        private const val APP_PACKAGE = "cn.hlhlawyer.lawlink.dialer"
        private const val ANDROID_ID = "android-id-1"
        private const val GOLDEN_FINGERPRINT =
            "2dd51c29a6d006de16016c4c4c464d787bdf12995636e61d9d54f514efc17cf7"
    }

    @Test
    fun fingerprintIsStableAndNeverReturnsRawId() {
        val first = DeviceIdentity.hash(APP_PACKAGE, ANDROID_ID)
        val second = DeviceIdentity.hash(APP_PACKAGE, ANDROID_ID)

        assertEquals(first, second)
        assertEquals(64, first.length)
        assertTrue(first.matches(Regex("^[0-9a-f]{64}$")))
        assertFalse(first.contains(ANDROID_ID))
        assertFalse(first.contains(APP_PACKAGE))
    }

    @Test
    fun differentPackagesProduceDifferentFingerprints() {
        assertNotEquals(
            DeviceIdentity.hash(APP_PACKAGE, ANDROID_ID),
            DeviceIdentity.hash("cn.example.other.dialer", ANDROID_ID),
        )
    }

    @Test
    fun fingerprintUsesTheVersionedDomainSeparatedInput() {
        assertEquals(
            GOLDEN_FINGERPRINT,
            DeviceIdentity.hash(APP_PACKAGE, ANDROID_ID),
        )
    }

    @Test
    fun androidIdIsTrimmedAndLowercasedBeforeHashing() {
        assertEquals(
            DeviceIdentity.hash(APP_PACKAGE, ANDROID_ID),
            DeviceIdentity.hash(APP_PACKAGE, "  Android-ID-1  "),
        )
    }

    @Test
    fun missingPackageNameFailsWithAnExplicitStatus() {
        val error = assertThrows(DeviceIdentityException::class.java) {
            DeviceIdentity.hash("   ", ANDROID_ID)
        }

        assertEquals("DEVICE_FINGERPRINT_UNAVAILABLE", error.code)
    }

    @Test
    fun missingAndroidIdFailsWithAnExplicitStatus() {
        val error = assertThrows(DeviceIdentityException::class.java) {
            DeviceIdentity.hash(APP_PACKAGE, "   ")
        }

        assertEquals("DEVICE_FINGERPRINT_UNAVAILABLE", error.code)
    }

    @Test
    fun injectedAndroidIdIsNormalizedBeforeHashing() {
        assertEquals(
            DeviceIdentity.hash(APP_PACKAGE, ANDROID_ID),
            DeviceIdentity.fingerprint(APP_PACKAGE) {
                "  Android-ID-1  "
            },
        )
    }

    @Test
    fun nullAndroidIdProviderFailsWithAnExplicitStatus() {
        val error = assertThrows(DeviceIdentityException::class.java) {
            DeviceIdentity.fingerprint(APP_PACKAGE) { null }
        }

        assertEquals("DEVICE_FINGERPRINT_UNAVAILABLE", error.code)
    }

    @Test
    fun securityExceptionFromAndroidIdProviderIsNotLeaked() {
        val error = assertThrows(DeviceIdentityException::class.java) {
            DeviceIdentity.fingerprint(APP_PACKAGE) {
                throw SecurityException("raw-android-id-1")
            }
        }

        assertEquals("DEVICE_FINGERPRINT_UNAVAILABLE", error.code)
        assertFalse(error.message.orEmpty().contains("raw-android-id-1"))
    }
}
