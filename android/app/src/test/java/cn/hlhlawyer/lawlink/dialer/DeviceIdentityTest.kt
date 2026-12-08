package cn.hlhlawyer.lawlink.dialer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceIdentityTest {
    @Test
    fun fingerprintIsStableAndNeverReturnsRawId() {
        val first = DeviceIdentity.hash("android-id-1")
        val second = DeviceIdentity.hash("android-id-1")

        assertEquals(first, second)
        assertEquals(64, first.length)
        assertTrue(first.matches(Regex("^[0-9a-f]{64}$")))
        assertFalse(first.contains("android-id-1"))
    }

    @Test
    fun fingerprintUsesTheVersionedDomainSeparatedInput() {
        assertEquals(
            "73337a80080eb1da1c1e417f850a82b9944ee356ef28f8429bc5d4382243ca6b",
            DeviceIdentity.hash("android-id-1"),
        )
    }

    @Test
    fun missingAndroidIdFailsWithAnExplicitStatus() {
        val error = assertThrows(DeviceIdentityException::class.java) {
            DeviceIdentity.hash("   ")
        }

        assertEquals(DeviceIdentityException.ANDROID_ID_UNAVAILABLE, error.code)
    }
}
