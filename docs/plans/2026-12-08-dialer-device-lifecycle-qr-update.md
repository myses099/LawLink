# 自动外呼设备生命周期、扫码绑定与在线更新实施计划

> **For implementer:** Use TDD throughout. Write the failing test first, run it,
> confirm the expected failure, then implement only enough to pass.

**Goal:** Ship a formally signed Android dialer `1.3` with QR-only pairing,
one active device per device and salesperson, synchronized pause/resume,
reliable system-dialer launching, legal representative display, and manual
in-app updates.

**Architecture:** Keep the existing Next.js/Prisma server, Capacitor Android
shell, and system telephone UI. Add device fingerprint uniqueness and QR
pairing to the existing device-token protocol, expose device-authenticated
session controls, and publish a signed APK plus version manifest through Caddy.

**Tech Stack:** Next.js 16, Prisma/PostgreSQL, Capacitor 7, Kotlin Android,
`@capacitor-mlkit/barcode-scanning@7.5.0`, `qrcode@1.5.4`, Vitest, JUnit,
Gradle, Ugreen NAS Docker/Caddy.

---

## Task 1: Add QR and scanner dependencies

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `android/app/capacitor.build.gradle`
- Modify: `android/capacitor.settings.gradle`

**Step 1: Install server QR generation**

```powershell
npm install qrcode@1.5.4
npm install --save-dev @types/qrcode
```

**Step 2: Install Capacitor 7-compatible scanner**

```powershell
npm install @capacitor-mlkit/barcode-scanning@7.5.0
npx cap sync android
```

**Step 3: Verify dependency graph**

```powershell
npm ls qrcode @capacitor-mlkit/barcode-scanning
```

Expected: both packages resolve without peer-dependency errors.

**Step 4: Commit**

```powershell
git add package.json package-lock.json android/capacitor.settings.gradle android/app/capacitor.build.gradle
git commit -m "chore(dialer): add QR generation and scanning dependencies"
```

---

## Task 2: Add device fingerprint schema fields

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261208180000_crm_dial_device_identity/migration.sql`
- Test: `src/tests/lib/crm-schema.test.ts`

**Step 1: Write failing schema test**

Add assertions that `CrmDialDevice` exposes:

```ts
expect(schema).toContain("fingerprintHash");
expect(schema).toContain("revocationReason");
```

Add an assertion that `CrmDialCommand` exposes:

```ts
expect(schema).toContain("legalRepresentativeSnapshot");
```

**Step 2: Run test and confirm failure**

```powershell
npx vitest run src/tests/lib/crm-schema.test.ts
```

Expected: FAIL because the fields are absent.

**Step 3: Implement migration**

Add:

```prisma
model CrmDialDevice {
  // existing fields
  fingerprintHash String? @db.VarChar(64)
  revocationReason String?
}
```

Add to `CrmDialCommand`:

```prisma
legalRepresentativeSnapshot String?
```

SQL:

```sql
ALTER TABLE "CrmDialDevice"
  ADD COLUMN "fingerprintHash" VARCHAR(64),
  ADD COLUMN "revocationReason" TEXT;

ALTER TABLE "CrmDialCommand"
  ADD COLUMN "legalRepresentativeSnapshot" TEXT;
```

**Step 4: Run schema test**

```powershell
npx prisma generate
npx vitest run src/tests/lib/crm-schema.test.ts
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add prisma/schema.prisma prisma/migrations/20261208180000_crm_dial_device_identity/migration.sql src/tests/lib/crm-schema.test.ts
git commit -m "feat(dialer): add device identity and legal representative fields"
```

---

## Task 3: Consolidate duplicate active devices

**Files:**
- Modify: `prisma/migrations/20261208180000_crm_dial_device_identity/migration.sql`
- Test: `src/tests/lib/crm-dialer-migration.test.ts`

**Step 1: Write failing migration test**

Test that the SQL:

- ranks active devices by `lastHeartbeatAt DESC NULLS LAST`,
- keeps exactly one device per `userId`,
- sets `revokedAt`, `online=false`,
  `revocationReason='DUPLICATE_CONSOLIDATION'` on extras,
- creates the active-user unique index only after cleanup.

**Step 2: Run and confirm failure**

```powershell
npx vitest run src/tests/lib/crm-dialer-migration.test.ts
```

Expected: FAIL.

**Step 3: Implement cleanup and indexes**

Use a CTE with `ROW_NUMBER() OVER (PARTITION BY "userId" ORDER BY ...)`.

Create:

```sql
CREATE UNIQUE INDEX "CrmDialDevice_fingerprint_active_key"
  ON "CrmDialDevice" ("fingerprintHash")
  WHERE "revokedAt" IS NULL AND "fingerprintHash" IS NOT NULL;

CREATE UNIQUE INDEX "CrmDialDevice_user_active_key"
  ON "CrmDialDevice" ("userId")
  WHERE "revokedAt" IS NULL;
```

**Step 4: Run migration tests**

```powershell
npx vitest run src/tests/lib/crm-dialer-migration.test.ts
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add prisma/migrations/20261208180000_crm_dial_device_identity/migration.sql src/tests/lib/crm-dialer-migration.test.ts
git commit -m "feat(dialer): enforce one active device per phone and user"
```

---

## Task 4: Compute a stable Android fingerprint

**Files:**
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DeviceIdentity.kt`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DeviceIdentityTest.kt`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt`

**Step 1: Write failing Kotlin test**

```kotlin
@Test
fun fingerprintIsStableAndNeverReturnsRawId() {
    val first = DeviceIdentity.hash(
        "cn.hlhlawyer.lawlink.dialer",
        "android-id-1",
    )
    val second = DeviceIdentity.hash(
        "cn.hlhlawyer.lawlink.dialer",
        "android-id-1",
    )

    assertEquals(first, second)
    assertEquals(64, first.length)
    assertFalse(first.contains("android-id-1"))
}

@Test
fun injectedAndroidIdProviderFailsClosed() {
    assertThrows(DeviceIdentityException::class.java) {
        DeviceIdentity.fingerprint("cn.hlhlawyer.lawlink.dialer") {
            throw SecurityException("provider failure")
        }
    }
}
```

Also cover different package names producing different fingerprints, the fixed
golden vector for the approved package and `android-id-1`, ID normalization,
and blank package/ID input.

Golden vector: `cn.hlhlawyer.lawlink.dialer` + `android-id-1` must hash to
`2dd51c29a6d006de16016c4c4c464d787bdf12995636e61d9d54f514efc17cf7`.

**Step 2: Confirm RED**

```powershell
$env:JAVA_HOME='C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot'
$env:ANDROID_HOME='D:\AndroidSdkLawLink'
. scripts/dialer-release-drive.ps1
$mapping = New-AsciiRepoJunction -RepoRoot (Get-Location)
try {
  & "$($mapping.Root)\android\gradlew.bat" `
    -p "$($mapping.Root)\android" `
    testDebugUnitTest --tests '*DeviceIdentityTest' `
    --no-daemon --console=plain
} finally {
  Remove-AsciiRepoJunction -Mapping $mapping -RepoRoot (Get-Location)
}
```

Expected: FAIL because the package-scoped hash/read seam and stable failure
behavior are not implemented.

**Step 3: Implement**

Use SHA-256 over:

```text
lawlink:crm-dialer:device:v1:<context.packageName>:<normalized ANDROID_ID>
```

Use the actual Android `context.packageName`, or `BuildConfig.APPLICATION_ID`
only after proving it is identical. Normalize the ID with
`trim().lowercase(Locale.ROOT)`. Read `Settings.Secure.ANDROID_ID` through an
injectable provider for JVM tests. A blank package/ID, null provider, or any
provider/digest exception fails with `DEVICE_FINGERPRINT_UNAVAILABLE`; never
fall back to IMEI or serial numbers, and never persist or transmit the raw ID.
The plugin boundary catches all `Exception` values and rejects with the same
stable code and a generic Chinese message without exposing the original
exception or Android ID.

**Step 4: Confirm GREEN**

Run the Task 4 Gradle command.

```powershell
& 'Z:\android\gradlew.bat' -p Z:\android compileDebugKotlin
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DeviceIdentity.kt android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DeviceIdentityTest.kt android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt
git add docs/plans/2026-12-08-dialer-device-lifecycle-qr-update.md
git commit -m "fix(dialer): scope device fingerprint to app package"
```

---

## Task 5: Enforce pairing uniqueness on the server

**Files:**
- Modify: `src/server/crm/dialer/devices.ts`
- Modify: `src/app/api/dialer/device/pair/route.ts`
- Test: `src/tests/server/crm-dialer-devices.test.ts`
- Test: `src/tests/integration/crm-dialer-devices.postgres.test.ts`

**Step 1: Write failing tests**

Cover:

- same fingerprint active under another user returns
  `DEVICE_BOUND_TO_ANOTHER_USER`;
- same fingerprint active under same user returns
  `DEVICE_ALREADY_BOUND`;
- user already has another active device returns
  `USER_ALREADY_HAS_DEVICE`;
- revoked device may bind to another user.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/server/crm-dialer-devices.test.ts
```

Expected: FAIL.

**Step 3: Implement transaction checks**

In `exchangeDialDevicePairingCode`:

- validate 64-char lowercase SHA-256 fingerprint;
- acquire the dialer state lock;
- query active fingerprint and active user devices;
- reject with stable error codes before creating a token;
- persist `fingerprintHash`.

**Step 4: Confirm GREEN**

```powershell
npx vitest run src/tests/server/crm-dialer-devices.test.ts
npm run test:crm-dialer-postgres
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add src/server/crm/dialer/devices.ts src/app/api/dialer/device/pair/route.ts src/tests/server/crm-dialer-devices.test.ts src/tests/integration/crm-dialer-devices.postgres.test.ts
git commit -m "feat(dialer): enforce one device and one account binding"
```

---

## Task 6: Generate pairing QR data on the server

**Files:**
- Modify: `src/server/crm/dialer/devices.ts`
- Modify: `src/server/crm/dialer/actions.ts`
- Test: `src/tests/server/crm-dialer-devices.test.ts`

**Step 1: Write failing QR payload test**

Assert the pairing action returns:

```ts
{
  qrPayload: "lawlink-pair:v1:<token>",
  expiresAt: Date,
}
```

Assert the QR payload does not contain `lawlink.hlhlawyer.cn` or a user ID.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/server/crm-dialer-devices.test.ts
```

**Step 3: Implement**

Keep the existing random pairing token internally. Return only the opaque
payload, never render the short device code in sales UI.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add src/server/crm/dialer/devices.ts src/server/crm/dialer/actions.ts src/tests/server/crm-dialer-devices.test.ts
git commit -m "feat(dialer): return opaque QR pairing payloads"
```

---

## Task 7: Render QR codes in the desktop call console

**Files:**
- Modify: `src/app/(app)/crm/call-console/_components/device-pairing.tsx`
- Test: `src/tests/app/crm-call-console.test.tsx`

**Step 1: Write failing UI test**

Assert:

- clicking “生成绑定二维码” shows an image with label “设备绑定二维码”;
- the 12-character pairing code is not shown;
- only one current device row is rendered;
- revoked devices are never passed to this component.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/app/crm-call-console.test.tsx
```

**Step 3: Implement**

Use `qrcode.toDataURL(pairing.qrPayload)` in the server action or a server
utility, then render an accessible `<img alt="设备绑定二维码">`.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add 'src/app/(app)/crm/call-console/_components/device-pairing.tsx' src/tests/app/crm-call-console.test.tsx
git commit -m "feat(crm): pair dialer devices by QR code"
```

---

## Task 8: Add authenticated device revocation

**Files:**
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt`
- Create: `src/app/api/dialer/device/revoke/route.ts`
- Test: `src/tests/app/crm-dialer-api.test.ts`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerApiTest.kt`

**Step 1: Write failing route and API tests**

Assert:

- valid device token revokes its own device;
- another device ID cannot be revoked;
- response is empty JSON on success;
- `clearPairing()` calls revoke before clearing secure storage.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/app/crm-dialer-api.test.ts
& 'Z:\android\gradlew.bat' -p Z:\android testDebugUnitTest --tests '*DialerApiTest'
```

Expected: FAIL.

**Step 3: Implement**

Add `DialerApi.revoke(credentials)` and a `POST /api/dialer/device/revoke`
route authenticated by the existing bearer token.

On network failure, keep local credentials and return a clear retry error.

**Step 4: Confirm GREEN**

Run both commands from Step 2.

**Step 5: Commit**

```powershell
git add android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt src/app/api/dialer/device/revoke/route.ts src/tests/app/crm-dialer-api.test.ts android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerApiTest.kt
git commit -m "feat(dialer): revoke server binding when phone unbinds"
```

---

## Task 9: Replace mobile server URL and code inputs with QR scanning

**Files:**
- Modify: `src/mobile/dialer/index.html`
- Modify: `src/mobile/dialer/app.js`
- Modify: `android/app/src/main/AndroidManifest.xml`
- Test: `src/tests/lib/android-dialer-contract.test.ts`

**Step 1: Write failing contract tests**

Assert the mobile page:

- has “扫码绑定”;
- does not contain `server-url`;
- does not contain the visible pairing-code input;
- includes a camera permission declaration;
- invokes the barcode-scanning plugin.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/lib/android-dialer-contract.test.ts
```

**Step 3: Implement**

Use `BarcodeScanner.scan()` and accept only payloads matching:

```text
lawlink-pair:v1:<token>
```

The native pair plugin uses `BuildConfig.LAWLINK_BASE_URL`; no user input.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add src/mobile/dialer/index.html src/mobile/dialer/app.js android/app/src/main/AndroidManifest.xml src/tests/lib/android-dialer-contract.test.ts
git commit -m "feat(dialer): replace manual pairing with QR scan"
```

---

## Task 10: Add mobile session status and pause/resume APIs

**Files:**
- Create: `src/app/api/dialer/session/status/route.ts`
- Create: `src/app/api/dialer/session/control/route.ts`
- Modify: `src/server/crm/dialer/sessions.ts`
- Test: `src/tests/app/crm-dialer-api.test.ts`
- Test: `src/tests/server/crm-dialer-session.test.ts`

**Step 1: Write failing tests**

Test:

- status returns current session for the authenticated device only;
- pause changes `ACTIVE` to `PAUSED`;
- resume changes `PAUSED` or `PAUSED_WECHAT` to `ACTIVE`;
- current active command blocks resume;
- a different device token cannot change the session.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/app/crm-dialer-api.test.ts src/tests/server/crm-dialer-session.test.ts
```

**Step 3: Implement**

Use a shared helper in `sessions.ts` that resolves the authenticated device
user and calls the existing pause/resume transaction with that actor.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add src/app/api/dialer/session/status/route.ts src/app/api/dialer/session/control/route.ts src/server/crm/dialer/sessions.ts src/tests/app/crm-dialer-api.test.ts src/tests/server/crm-dialer-session.test.ts
git commit -m "feat(dialer): expose device-authenticated session controls"
```

---

## Task 11: Add synchronized pause/resume controls to the mobile UI

**Files:**
- Modify: `src/server/crm/dialer/sessions.ts`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt`
- Modify: `src/mobile/dialer/index.html`
- Modify: `src/mobile/dialer/app.js`
- Modify: `src/mobile/dialer/styles.css`
- Create: `src/mobile/dialer/session-controls.js`
- Test: `src/tests/app/crm-dialer-api.test.ts`
- Test: `src/tests/server/crm-dialer-session.test.ts`
- Test: `src/tests/lib/android-dialer-contract.test.ts`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerApiTest.kt`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerPairingFlowTest.kt`
- Modify: `docs/plans/2026-12-08-dialer-device-lifecycle-qr-update.md`

**Step 1: Write failing UI contract tests**

Assert the page contains:

- “暂停外呼”;
- “继续外呼”;
- separate “启动后台服务” / “停止后台服务”;
- no label implying pause hangs up the current phone call.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/lib/android-dialer-contract.test.ts
```

**Step 3: Implement**

Add native plugin methods:

- `sessionStatus()`
- `pauseSession()`
- `resumeSession()`

Session status returns the authenticated device's `deviceOnline` state.
Pause only requires a paired device with confirmed server status; resume also
requires online state and dialing permissions. Refresh device and session with
one in-flight plus one trailing request in the existing 1.5 second loop.
Ordinary schedules join the active generation and return its completion
promise; they never create a trailing request. `invalidate()` marks the active
generation stale, and a subsequent force schedule creates or reuses exactly one
tail generation. The tail receives a fresh epoch only when it starts. Busy stays
true across the current-to-tail transition, observer errors cannot corrupt
state, and an operation awaits at most one current/tail generation.

**Step 4: Confirm GREEN**

Run the same test command.

The contract test also runs a real asynchronous 220ms probe with continuous
10ms ticks and 60ms requests. It waits for ordinary schedule promises while the
interval is still running, checks `isCurrent(token)` before applying results,
and verifies no infinite tail, bounded concurrency, invalidate/force merging,
exception recovery, busy observer isolation, and bounded `retryAfterMillis`.

**Step 5: Commit**

```powershell
git add src/server/crm/dialer/sessions.ts android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt src/mobile/dialer/index.html src/mobile/dialer/app.js src/mobile/dialer/styles.css src/mobile/dialer/session-controls.js src/tests/app/crm-dialer-api.test.ts src/tests/server/crm-dialer-session.test.ts src/tests/lib/android-dialer-contract.test.ts android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerApiTest.kt android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerPairingFlowTest.kt docs/plans/2026-12-08-dialer-device-lifecycle-qr-update.md
git commit -m "fix(dialer): bound refresh coordinator promises"
```

---

## Task 12: Persist and display legal representative snapshots

**Files:**
- Modify: `src/server/crm/dialer/commands.ts`
- Modify: `src/app/api/dialer/commands/next/route.ts`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerRuntimeState.kt`
- Modify: `src/mobile/dialer/app.js`
- Test: `src/tests/server/crm-dialer-outcomes.test.ts`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerApiTest.kt`

**Step 1: Write failing tests**

Assert:

- command creation uses `Client.legalRep`;
- falls back to `EnterpriseArchive.legalRepresentative`;
- mobile command parsing includes `legalRepresentative`;
- runtime state carries it through all phases.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/server/crm-dialer-outcomes.test.ts
& 'Z:\android\gradlew.bat' -p Z:\android testDebugUnitTest --tests '*DialerApiTest'
```

**Step 3: Implement snapshot and UI field**

Add “法定代表人：xxx” to the live-call card.

**Step 4: Confirm GREEN**

Run both Step 2 commands.

**Step 5: Commit**

```powershell
git add src/server/crm/dialer/commands.ts src/app/api/dialer/commands/next/route.ts android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerRuntimeState.kt src/mobile/dialer/app.js src/tests/server/crm-dialer-outcomes.test.ts android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerApiTest.kt
git commit -m "feat(dialer): show legal representative on mobile"
```

---

## Task 13: Fail immediately when the system dialer does not open

**Files:**
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt`
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/CallStartPolicy.kt`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallStartPolicyTest.kt`

**Step 1: Write failing tests**

Test:

- a ten-second idle timeout returns `SYSTEM_DIALER_NOT_OPENED`;
- no progress duration is submitted for that failure;
- any non-idle state cancels the timeout path.

**Step 2: Confirm RED**

```powershell
& 'Z:\android\gradlew.bat' -p Z:\android testDebugUnitTest --tests '*CallStartPolicyTest'
```

**Step 3: Implement**

Replace the 25-second wait with a 10-second policy. On timeout:

- complete with `FAILED`;
- `failureCode=SYSTEM_DIALER_NOT_OPENED`;
- duration 0;
- show “请开启小米后台弹出界面权限”.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/CallStartPolicy.kt android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallStartPolicyTest.kt
git commit -m "fix(dialer): fail fast when system phone does not open"
```

---

## Task 14: Launch the system call screen through a foreground activity

**Files:**
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutgoingCallActivity.kt`
- Modify: `android/app/src/main/AndroidManifest.xml`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallLaunchContractTest.kt`

**Step 1: Write failing contract test**

Assert:

- manifest includes `USE_FULL_SCREEN_INTENT`;
- Activity handles `ACTION_CALL`;
- service no longer directly invokes system dialer from background;
- pending intent targets `OutgoingCallActivity`.

**Step 2: Confirm RED**

```powershell
& 'Z:\android\gradlew.bat' -p Z:\android testDebugUnitTest --tests '*CallLaunchContractTest'
```

**Step 3: Implement**

Post a high-priority full-screen notification. `OutgoingCallActivity` then:

1. verifies the phone and background permissions;
2. starts the system dialer with `ACTION_CALL`;
3. finishes immediately;
4. reports `BACKGROUND_ACTIVITY_PERMISSION_REQUIRED` when launch fails.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutgoingCallActivity.kt android/app/src/main/AndroidManifest.xml android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallLaunchContractTest.kt
git commit -m "fix(dialer): launch system call UI from foreground activity"
```

---

## Task 15: Add update manifest parsing and version comparison

**Files:**
- Create: `src/mobile/dialer/update.js`
- Modify: `src/mobile/dialer/index.html`
- Modify: `src/mobile/dialer/app.js`
- Test: `src/tests/lib/dialer-update.test.ts`

**Step 1: Write failing tests**

Cover:

- newer `versionCode` produces an update;
- equal or lower `versionCode` does not;
- malformed HTTPS URL, invalid SHA256 and missing fields are rejected;
- current version failure keeps the App usable.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/lib/dialer-update.test.ts
```

**Step 3: Implement**

Fetch:

```text
https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.json
```

Render an update card with version and notes.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add src/mobile/dialer/update.js src/mobile/dialer/index.html src/mobile/dialer/app.js src/tests/lib/dialer-update.test.ts
git commit -m "feat(dialer): detect published app updates"
```

---

## Task 16: Download, verify and install updated APK

**Files:**
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/AppUpdateInstaller.kt`
- Modify: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt`
- Modify: `android/app/src/main/AndroidManifest.xml`
- Modify: `android/app/src/main/res/xml/file_paths.xml`
- Test: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/AppUpdateInstallerTest.kt`

**Step 1: Write failing tests**

Test:

- SHA256 mismatch deletes the downloaded file;
- valid file produces a FileProvider URI;
- installer Intent has `application/vnd.android.package-archive`;
- missing unknown-source permission resolves to settings.

**Step 2: Confirm RED**

```powershell
& 'Z:\android\gradlew.bat' -p Z:\android testDebugUnitTest --tests '*AppUpdateInstallerTest'
```

**Step 3: Implement**

Add `REQUEST_INSTALL_PACKAGES`, download to cache, verify SHA256, then launch
the Android package installer. Never install silently.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/AppUpdateInstaller.kt android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt android/app/src/main/AndroidManifest.xml android/app/src/main/res/xml/file_paths.xml android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/AppUpdateInstallerTest.kt
git commit -m "feat(dialer): download and verify APK updates"
```

---

### Task15/16 transport hardening amendment

Review adds these mandatory controls to Tasks 15 and 16:

- Manifest fetch uses `redirect: "error"` and rejects any response whose
  `redirected` flag is not false or whose URL differs from the fixed HTTPS
  manifest URL.
- Read the manifest response body through `ReadableStreamDefaultReader`,
  enforce the 64 KiB limit on received bytes, cancel the reader on overflow or
  failure, release the lock in `finally`, and decode UTF-8 only after the byte
  limit is proven.
- Apply the timeout to one `loadManifestOnce` transaction covering fetch, body
  read, UTF-8 decode, JSON parsing, and schema validation. The same timeout
  promise races each reader read, so a reader that hangs after fetch cannot
  outlive the deadline even when `AbortController` is unavailable.
- Preserve fixed transport codes such as `UPDATE_HTTP`, `UPDATE_REDIRECT`,
  `UPDATE_MANIFEST_LENGTH`, `UPDATE_APK_LENGTH`, `UPDATE_SCHEMA`,
  `UPDATE_NETWORK`, `UPDATE_TIMEOUT`, `UPDATE_TOTAL_TIMEOUT`, and
  `UPDATE_HASH`; the UI displays only mapped safe diagnostics. A redirect
  rejected by real fetch as an indistinguishable `TypeError` remains
  `UPDATE_NETWORK`; `UPDATE_REDIRECT` is used only when `redirected` or the
  response URL proves a redirect.
- Android downloads have a five-minute total deadline in addition to connect
  and read timeouts. Every read checks cancellation and elapsed time, and all
  failure paths disconnect, close streams, delete temporary files, and release
  the single-update lock.
- Plugin destruction cancels the active connection, cleans temporary files,
  releases the update lock, and shuts down its executors.
- Every update run receives a monotonically increasing run token. The main
  thread install callback atomically checks that the token is still active and
  immutable verified metadata: file ownership, existence, and verified length.
  SHA256 is computed only on the download worker and stored in the prepared
  object as `verifiedSha256`; it is never recomputed on the Android main
  thread. Cancelled or stale callbacks cannot launch an installer, and stale
  files have token-specific names so old cleanup cannot delete a new run's APK.
- Background refresh never overwrites an in-flight download UI. Repeated
  updates use “重新下载并安装”; “重新打开安装器” is not shown unless a prepared
  URI is retained.

Tests must exercise real stream bodies, never-resolving fetch with abort,
redirects, missing or forged length headers, slow trickle downloads, injected
clock and connection, cancellation, lifecycle lock release, FileProvider
registration, and safe error-code propagation.

---

## Task 17: Add stable release signing and Android 1.3 metadata

**Files:**
- Modify: `android/app/build.gradle`
- Create: `scripts/build-dialer-release.ps1`
- Create: `scripts/test-dialer-release-signing.ps1`
- Create: `scripts/dialer-release-drive.ps1`
- Create: `scripts/test-dialer-release-drive.ps1`
- Create: `android/release-cert-sha256.txt`
- Create outside Git: DPAPI signing credentials and AES-256 keystore backup

**Step 1: Generate release keystore**

Run `keytool` without writing plaintext credentials into the repository.
Store the keystore outside Git and keep its passwords only in a DPAPI
CurrentUser credential record.

**Step 2: Configure release signing**

`build.gradle` must read only these child-process environment variables:

- `KEYSTORE_PATH`
- `STORE_PASSWORD`
- `KEY_PASSWORD`
- `KEY_ALIAS`

Any task that configures release signing must fail closed if one variable is
missing. The guard runs in `gradle.taskGraph.whenReady` against resolved tasks,
not raw `startParameter.taskNames`. `aR` abbreviation, `signingReport`,
`assemble`, `build`, `bundle`, `packageRelease`, and
`-PrequireReleaseSigning=true` are mandatory negative-test entry points. The
official fail-closed summary runs three consecutive rounds.

Add the fixed build-time `LAWLINK_BASE_URL` and increment:

```gradle
versionCode 4
versionName "1.3"
```

**Step 3: Create encrypted recovery material**

The wrapper decrypts the repository-external DPAPI signing record and exposes
signing values only to a dedicated `assembleRelease` Gradle child process.
`clean/testDebugUnitTest` run in a separate first child with no signing
variables; the wrapper process removes those variables before decryption.

It also creates a portable AES-256 encrypted keystore bundle using a random
recovery passphrase. Store that passphrase in both a DPAPI CurrentUser file
and Windows Credential Manager. `-ExportRecoveryKit` produces the AES bundle
and checksums in one ACL-protected directory, with the one-time recovery
instructions containing the passphrase in a separate sibling directory.
No directory contains both the AES bundle and passphrase instructions.
`-RestoreBackup`
accepts an explicit recovery passphrase file or SecureString, does not read
DPAPI/Credential Manager, decrypts to an explicit target, verifies the
keystore hash and certificate, then creates unique empty ASCII build/output
roots and runs `clean assembleRelease` with the recovered JKS. The actual APK
path honors `LAWLINK_ANDROID_BUILD_ROOT`; the APK certificate is compared
with both the recovered JKS and pinned certificate. `-RebuildLocalCredentials`
can write a new DPAPI CurrentUser record pointing at the restored JKS.

Do not keep `android/keystore.properties` or any plaintext password backup.
Secret path inputs are canonicalized, must remain outside Git, and must not
traverse symbolic links or junctions.

**Step 4: Build release APK**

```powershell
npm run release:dialer:build
```

The wrapper handles JDK 21, Android SDK, and the ASCII build path through a
unique NTFS junction on a local fixed volume. It verifies mapped
`settings.gradle`, `gradlew.bat`, and `variables.gradle` bytes, creates and
deletes a probe under `android/build`, and runs `gradlew help` before any build
task. Failure removes the junction and aborts; cleanup removes only the link
and verifies the source repository remains. Tests cover occupied paths,
junction content, help execution, link-only cleanup, and absence of removable
drive mapping calls. Gradle child processes use a short ASCII `TEMP`/`TMP`
root to avoid JDK loopback socket path failures. All Gradle calls use
`--console=plain`.

**Step 5: Verify signature and version**

```powershell
apksigner verify --verbose android/app/build/outputs/apk/release/app-release.apk
aapt dump badging android/app/build/outputs/apk/release/app-release.apk
```

Expected: v1/v2 signatures verify; `versionCode=4`, `versionName=1.3`;
the certificate SHA256 exactly matches `android/release-cert-sha256.txt`.

**Step 6: Run fail-closed tests**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-dialer-release-signing.ps1
```

**Step 7: Commit source changes only**

Commit the Gradle configuration, wrapper, negative test, and certificate
fingerprint. Never commit credentials, keystores, APKs, or decrypted backups.

```powershell
git commit -m "fix(dialer): harden signed release credentials"
```

---

## Task 18: Publish latest APK and update manifest

**Files:**
- Create: `scripts/write-dialer-release-manifest.mjs`
- Test: `src/tests/lib/dialer-release-manifest.test.ts`
- Modify: `package.json`

**Step 1: Write failing manifest test**

Assert the script emits:

```json
{
  "versionCode": 4,
  "versionName": "1.3",
  "apkUrl": "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
  "sha256": "64-lowercase-hex",
  "minSupportedVersionCode": 4,
  "publishedAt": "ISO-8601",
  "releaseNotes": "string"
}
```

The public `apkUrl` remains the fixed latest URL required by the app. Local
staging also keeps an immutable copy:

```text
.release/dialer/v<versionCode>/<sha256>/lawlink-dialer-v<versionCode>.apk
.release/dialer/v<versionCode>/<sha256>/lawlink-dialer-v<versionCode>.json
```

The latest APK and pointer manifest are atomically replaced without a
delete-then-rename sequence.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/lib/dialer-release-manifest.test.ts
```

**Step 3: Implement script**

Copy the caller APK exactly once into a temporary snapshot. All aapt,
apksigner, SHA256, immutable staging, and latest-pointer operations use that
snapshot. Verify:

- package `cn.hlhlawyer.lawlink.dialer`
- `versionCode=4`
- `versionName=1.3`
- not debuggable
- APK Signature Scheme v1 and v2
- exactly one signer
- certificate SHA256 matching `android/release-cert-sha256.txt`

Write files through same-directory temporary files, fsync them, and atomically
rename them. Fail on invalid metadata, signature, version, hash, URL,
timestamp, or release notes.

`DEFAULT_RELEASE_NOTES` must explicitly contain all six required terms:
`卸载`, `1.2`, `安装`, `1.3`, `正式签名`, `重新扫码`.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
npm run release:dialer:manifest -- --help
git commit -m "fix(dialer): publish immutable signed APK snapshots"
```

---

## Task 19: Update the call-console device query and UI

**Files:**
- Modify: `src/app/(app)/crm/call-console/page.tsx`
- Modify: `src/app/(app)/crm/call-console/_components/call-console.tsx`
- Test: `src/tests/app/crm-call-console.test.tsx`

**Step 1: Write failing tests**

Assert:

- page query selects at most one unrevoked device;
- no device `<select>` is rendered when a single current device exists;
- no revoked device is displayed;
- an inconsistent second active row produces a support error rather than a
  selector.

**Step 2: Confirm RED**

```powershell
npx vitest run src/tests/app/crm-call-console.test.tsx
```

**Step 3: Implement single-device query**

Return exactly one current device.

**Step 4: Confirm GREEN**

Run the same test command.

**Step 5: Commit**

```powershell
git add 'src/app/(app)/crm/call-console/page.tsx' 'src/app/(app)/crm/call-console/_components/call-console.tsx' src/tests/app/crm-call-console.test.tsx
git commit -m "feat(crm): show only the current dialer device"
```

---

## Task 20: Run full verification

**Files:**
- No source changes expected.

**Step 1: TypeScript and unit tests**

```powershell
$env:STORAGE_ENCRYPTION_KEY='MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='
npx tsc --noEmit
npx vitest run
```

**Step 2: PostgreSQL tests**

```powershell
npm run test:crm-dialer-postgres
```

**Step 3: Android tests and build**

```powershell
$env:JAVA_HOME='C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot'
$env:ANDROID_HOME='D:\AndroidSdkLawLink'
& 'Z:\android\gradlew.bat' -p Z:\android clean testDebugUnitTest assembleRelease
```

**Step 4: Next production build**

```powershell
$env:NEXT_DIST_DIR='.next-build'
npx next build --webpack
```

**Step 5: Report and commit only fixes**

Do not claim pass unless all generated artifacts and migrations validate.

---

## Task 21: NAS database migration and device consolidation

**Files:**
- No application source changes.

**Step 1: Back up and verify**

Create a new NAS backup of database, storage, imports and runtime config.

**Step 2: Inspect ARM64 image**

Verify architecture, revision and migration files.

**Step 3: Apply migration**

Run the migration with production environment variables inside the NAS.

**Step 4: Verify**

Assert:

- `fingerprintHash` and `legalRepresentativeSnapshot` columns exist;
- both partial unique indexes exist;
- every user has at most one active device;
- revoked duplicates retain history.

**Step 5: Record evidence**

Do not delete backup or diagnostic command output.

---

## Task 22: Publish and verify application image and APK

**Files:**
- No application source changes.

**Step 1: Deploy runtime image**

Use the established `lawlink-runtime` image switch.

**Step 2: Verify health**

`/api/health`, `/api/ready` and `/login` must all return 200.

**Step 3: Upload APK and manifest**

Place in Caddy downloads:

- `lawlink-dialer-latest.apk`
- `lawlink-dialer-latest.json`

**Step 4: Public verification**

Download both public URLs again and verify APK length and SHA256.

**Step 5: Confirm rollback image**

Keep the previous image tag and backup path recorded.

---

## Task 23: QR, one-device and unpair true-device acceptance

**Files:**
- No source changes.

**Step 1: Install signed 1.3**

Uninstall old debug 1.2, install latest APK, and grant permissions.

**Step 2: QR binding**

Scan the desktop QR and verify one current device only.

**Step 3: Duplicate rejection**

Attempt duplicate scan and verify an explicit “先解绑” message.

**Step 4: Mobile unpair**

Use mobile unpair and verify the desktop device disappears.

**Step 5: Cleanup**

Revoke test leftovers and confirm zero diagnostic containers.

---

## Task 24: Pause/resume and call audio/hangup acceptance

**Files:**
- No source changes.

**Step 1: Pause from desktop**

Verify mobile reflects paused.

**Step 2: Resume from mobile**

Verify desktop reflects active.

**Step 3: Use designated test number**

Activate a guarded test session using `19232796077`.

**Step 4: Verify system call**

Confirm:

- system call screen appears;
- audio is audible;
- system red hang-up works;
- CallLog and desktop result match.

**Step 5: Verify failure mode**

Disable background popup permission and confirm
`SYSTEM_DIALER_NOT_OPENED` within 10 seconds with zero duration.

---

## Task 25: Update-flow acceptance and Skill update

**Files:**
- Modify: `C:/Users/Administrator/.codex/skills/lawlink-dialer-phone-qa/SKILL.md`
- Possibly add: `C:/Users/Administrator/.codex/skills/lawlink-dialer-phone-qa/references/release-and-qr-pairing.md`

**Step 1: Verify update manifest**

Create a temporary higher version manifest pointing to the same signed APK.

**Step 2: Verify App prompt**

Confirm App shows update version and notes.

**Step 3: Verify installer**

Click update, confirm SHA256 check and Android installer.

**Step 4: Update Skill**

Write the mature QR pairing, one-device constraint, mobile/desktop control,
release manifest, signed APK, public hash and true-call acceptance flows.

**Step 5: Validate Skill**

Run the skill validator with UTF-8:

```powershell
$env:PYTHONPATH='D:\CODEX数据库\AI法律\.tmp\skill-validator-deps'
$env:PYTHONUTF8='1'
python C:\Users\Administrator\.codex\skills\.system\skill-creator\scripts\quick_validate.py C:\Users\Administrator\.codex\skills\lawlink-dialer-phone-qa
```

Expected: `Skill is valid!`
