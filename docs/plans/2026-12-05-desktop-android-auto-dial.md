# 电脑控制安卓自动外呼一期实施计划

> **For implementers:** Use TDD throughout. Write the failing test first,
> run it, watch it fail for the expected reason, then implement the minimum
> behaviour and run the focused suite plus the relevant regression suite.

**Goal:** Deliver a desktop-controlled Android auto-dial loop for mobile
public-pool leads with company/phone rate limits, permanent do-not-call
handling, a safe 60-second confirmation flow, and audit-safe result marking.

**Architecture:** Next.js owns the session, candidate selection, dial commands,
policy checks, result marking and audit trail. A paired Android companion app
long-polls HTTPS commands, invokes the system dialer, reports state transitions
and reads only the matching outgoing call-log row. The desktop is the primary
operator UI.

**Tech Stack:** Next.js 16, TypeScript, Prisma/PostgreSQL, Vitest,
Capacitor, Android Kotlin, Gradle, encrypted device-token storage.

**Design:** `docs/plans/2026-12-05-desktop-android-auto-dial-design.md`

---

## Execution constraints

- Single writer: only one implementation agent may edit this checkout at a time.
- No production deployment or migration in this feature branch.
- Do not run production seed.
- No recording, call-audio processing, SMS or contacts access.
- Only mobile numbers enter the automatic queue.
- Permanent blocks always beat temporary limits.
- A company has at most one active dial command/lease.
- Android SDK 35 and JDK 21 are available on the current Windows host; APK and
  JVM tests run locally. Physical-device validation remains a separate gate.

## Task 1: Add domain values, phone classification and privacy-safe keys

**Files:**
- Create: `src/lib/crm/dialer/constants.ts`
- Create: `src/lib/crm/dialer/phone.ts`
- Create: `src/lib/crm/dialer/company-key.ts`
- Create: `src/lib/crm/dialer/key-derivation.ts`
- Create: `src/tests/lib/crm-dialer-phone.test.ts`
- Create: `src/tests/lib/crm-dialer-company-key.test.ts`

**Behaviour:**
- Classify normalized Chinese numbers as `MOBILE`, `LANDLINE` or `UNKNOWN`.
- `+8613800000000`, `13800000000` and equivalent stored forms classify mobile.
- Area-code and 400/800 numbers classify landline.
- Extensions do not affect the main-number identity.
- Derive a stable HMAC phone key using a domain-separated
  `STORAGE_ENCRYPTION_KEY`.
- Derive the stable company key from client ID only. Derive a separate
  credit-code alias used to discover client records that share a legal entity;
  never replace the stable client key when a credit code is later added or
  corrected. Never use a fuzzy company name as a permanent key.
- Define all dial/session/command/block enums and Chinese display labels.

**Step 1: Write failing tests**

Test mobile/landline/unknown classification, extension stripping, rejected
bare local landlines, stable client-key output, USCC alias propagation,
golden vectors and key-domain separation.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/lib/crm-dialer-phone.test.ts src/tests/lib/crm-dialer-company-key.test.ts`

Expected: module/function missing.

**Step 3: Implement the pure helpers**

Reuse `normalizeDialableContactPhone` and the existing enterprise phone
normalizer. Do not duplicate phone parsing.

**Step 4: Run — confirm GREEN**

Run the same focused command, then:

`npx vitest run src/tests/lib/enterprise-contact-phone.test.ts src/tests/lib/crm-dialer-phone.test.ts src/tests/lib/crm-dialer-company-key.test.ts`

**Step 5: Commit**

`git add src/lib/crm/dialer src/tests/lib/crm-dialer-phone.test.ts src/tests/lib/crm-dialer-company-key.test.ts`

`git commit -m "feat: add dialer domain and privacy keys"`

## Task 2: Add Prisma models and migration

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261205180000_crm_desktop_dialer/migration.sql`
- Create: `src/tests/lib/crm-dialer-migration.test.ts`

**Models:**
- `CrmDialSettings`
- `CrmDialDevice`
- `CrmDialSession`
- `CrmDialCommand`
- `CrmDialAttempt`
- `CrmDialBlock`
- `CrmPhoneNumber`
- `CrmCompanyLease`

Add indexes and unique constraints for:
- one company lease per company key;
- one attempt per command;
- one permanent/temporary block per scope-key/reason combination;
- command delivery by device/status/expiry;
- candidate lookup by client/auto-dial/mobile status;
- device token hash uniqueness.

Migration inserts the singleton settings row with the approved defaults:
mobile-only, 60-minute company interval, 2 distinct numbers/24h, 3 company
attempts/24h, 2 unanswered attempts/24h, 4-hour unanswered interval, 3
attempts/72h, 10-second short-call threshold, 60-second WeChat pause,
14-day WeChat block, 90-day refusal block, 30-day temporary refusal,
24-hour connected cooldown and 3-day default follow-up.

**Step 1: Add failing migration contract test**

Assert model/table names, critical columns, unique indexes, and default values.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/lib/crm-dialer-migration.test.ts`

**Step 3: Update schema and create the SQL migration**

Preserve all existing models and migrations.

**Step 4: Run — confirm GREEN**

`npm run prisma:generate`

`npm run prisma:validate`

`npx vitest run src/tests/lib/crm-dialer-migration.test.ts`

**Step 5: Commit**

`git add prisma/schema.prisma prisma/migrations/20261205180000_crm_desktop_dialer src/tests/lib/crm-dialer-migration.test.ts`

`git commit -m "feat: add desktop dialer data model"`

## Task 3: Add phone-number inventory and permanent block synchronisation

**Files:**
- Create: `src/server/crm/dialer/phone-inventory.ts`
- Create: `src/server/crm/dialer/blocks.ts`
- Create: `scripts/backfill-crm-dial-blocks.ts`
- Modify: `src/server/intakes/actions.ts`
- Modify: `src/server/crm/conversion.ts`
- Test: `src/tests/server/crm-dialer-blocks.test.ts`
- Test: `src/tests/integration/crm-dialer-blocks.postgres.test.ts`

**Behaviour:**
- Backfill mobile/landline inventory from `SalesLead.contactPhone`,
  `Client.phone`, and `Contact.phone`.
- Permanent-block existing intake/case/won/company-phone matches.
- A permanent company block blocks every number of that legal entity.
- A permanent phone block applies across all companies.
- Intake creation synchronises a permanent block before committing.
- Conversion to an existing case/won state synchronises immediately.
- Fuzzy company-name-only matches stop auto-dial but do not create a permanent
  block.
- Only a super-admin repair service may deactivate a permanent block, with audit.

**Step 1: Write failing unit and PostgreSQL tests**

Cover company block, exact phone across companies, intake hook, won hook,
priority over temporary blocks and audit.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/server/crm-dialer-blocks.test.ts`

Then run the PostgreSQL test with the existing isolated test-database env.

**Step 3: Implement inventory/block services and hooks**

Do not bulk-load all intake phone numbers into every candidate query; use the
block table plus a deterministic backfill.

**Step 4: Run — confirm GREEN**

Run focused unit/integration tests and:

`npx tsc --noEmit`

`npm run lint`

**Step 5: Commit**

`git commit -m "feat: synchronise dialer phone blocks"`

## Task 4: Implement the policy and candidate-selection engine

**Files:**
- Create: `src/lib/crm/dialer/policy.ts`
- Create: `src/server/crm/dialer/policy.ts`
- Create: `src/server/crm/dialer/candidates.ts`
- Create: `src/tests/lib/crm-dialer-policy.test.ts`
- Create: `src/tests/server/crm-dialer-candidates.test.ts`

**Behaviour:**
- Enforce Asia/Shanghai working windows and lunch break.
- Reject fixed/unknown/inactive numbers.
- Apply permanent blocks before every temporary rule.
- Apply number and company rules together; stricter rule wins.
- Number rules: unanswered 2/24h, 4-hour interval, 3/72h, 7-day cap.
- Company rules: 2 distinct numbers/24h, 3 attempts/24h, 60-minute interval,
  7-day cap when exceeded, one active company lease.
- After connected: company cooldown 24 hours; number not auto-dialled again.
- Rank candidates by decision-maker role, source confidence, primary flag,
  last success and stable tie-break.
- Fixed lines never appear in automatic candidates.

**Step 1: Write a table-driven failing policy suite**

Include boundary tests at exactly 4h, 24h, 60m, 72h and local-time boundaries.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/lib/crm-dialer-policy.test.ts src/tests/server/crm-dialer-candidates.test.ts`

**Step 3: Implement pure policy first, then Prisma candidate query**

No timezone calls to the host; use the existing Shanghai-time helpers.

**Step 4: Run — confirm GREEN**

`npx vitest run src/tests/lib/crm-dialer-policy.test.ts src/tests/server/crm-dialer-candidates.test.ts`

**Step 5: Commit**

`git commit -m "feat: enforce dialer frequency policy"`

## Task 5: Add device pairing, heartbeat and command APIs

**Files:**
- Create: `src/server/crm/dialer/devices.ts`
- Create: `src/server/crm/dialer/commands.ts`
- Create: `src/app/api/dialer/device/pair/route.ts`
- Create: `src/app/api/dialer/device/heartbeat/route.ts`
- Create: `src/app/api/dialer/commands/next/route.ts`
- Create: `src/app/api/dialer/commands/[id]/ack/route.ts`
- Create: `src/app/api/dialer/commands/[id]/progress/route.ts`
- Create: `src/app/api/dialer/commands/[id]/complete/route.ts`
- Test: `src/tests/server/crm-dialer-devices.test.ts`
- Test: `src/tests/app/crm-dialer-api.test.ts`

**Behaviour:**
- Desktop creates a one-time pairing code; phone exchanges it for a hashed
  device token stored only once.
- Heartbeat records app version/online state and rejects revoked devices.
- `next` long-polls up to 25 seconds for one command.
- Device authentication uses bearer token and device ID.
- Command transitions are idempotent and reject illegal transitions.
- Pending commands expire after 30 seconds and release the company lease.
- Duplicate `next` calls return the device’s active command.
- A device cannot receive a command for another user/session.

**Step 1: Write failing service/API tests**

Cover pair, revoke, heartbeat, duplicate poll, expiry, forged device, illegal
transition and one-company concurrency.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/server/crm-dialer-devices.test.ts src/tests/app/crm-dialer-api.test.ts`

**Step 3: Implement services and route handlers**

Use Node runtime for all command routes. Never log bearer tokens or full phones.

**Step 4: Run — confirm GREEN**

Run focused tests, then `npx tsc --noEmit`.

**Step 5: Commit**

`git commit -m "feat: add paired dialer command APIs"`

## Task 6: Implement session and call-result state machine

**Files:**
- Create: `src/server/crm/dialer/sessions.ts`
- Create: `src/server/crm/dialer/attempts.ts`
- Create: `src/server/crm/dialer/outcomes.ts`
- Create: `src/server/crm/dialer/actions.ts`
- Test: `src/tests/server/crm-dialer-session.test.ts`
- Test: `src/tests/server/crm-dialer-outcomes.test.ts`

**Behaviour:**
- Start/pause/resume/end session with CRM permission checks.
- Request next lead creates a 3-minute company lease and a PENDING command.
- `NO_ANSWER` and `SHORT_CALL` release company, keep lead in pool and update
  attempt history.
- `CONNECTED` atomically claims lead, sets owner, default follow-up +3 days,
  company cooldown 24h and pauses other numbers of the company.
- At 60 seconds expose a manual-confirmation prompt. A manual result may pause
  immediately; automatic pause requires final CallLog `CONNECTED` evidence.
- `WECHAT_ADDED` creates company block 14 days.
- `EXPLICIT_REFUSAL` creates company block 90 days.
- `COMPLAINT` creates permanent company block and ends the session.
- `DEAL_WON`, intake/case match always create permanent company/phone blocks.
- Result marking is one-click and does not require a mandatory summary on the
  automatic path.
- Duplicate progress/result posts are idempotent.

**Step 1: Write failing state-machine tests**

Test every transition and prioritize permanent blocks over all temporary rules.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/server/crm-dialer-session.test.ts src/tests/server/crm-dialer-outcomes.test.ts`

**Step 3: Implement minimal state machine**

Use Serializable transactions where claim and block updates race.

**Step 4: Run — confirm GREEN**

Run focused tests plus CRM activity and claim regressions.

**Step 5: Commit**

`git commit -m "feat: add dialer session and outcome state machine"`

## Task 7: Build the desktop call console

**Files:**
- Create: `src/app/(app)/crm/call-console/page.tsx`
- Create: `src/app/(app)/crm/call-console/_components/call-console.tsx`
- Create: `src/app/(app)/crm/call-console/_components/device-pairing.tsx`
- Create: `src/app/(app)/crm/call-console/_components/outcome-strip.tsx`
- Modify: `src/components/layout/nav-config.ts`
- Modify: `src/components/layout/mobile-bottom-nav.tsx` only if navigation tests require
- Test: `src/tests/app/crm-call-console.test.tsx`
- Test: `src/tests/app/crm-call-console-navigation.test.tsx`

**Behaviour:**
- Show device online/offline and last heartbeat.
- Start/pause/resume/end controls.
- Display current lead, masked number and call state.
- Display session counters.
- On 60 seconds, show the four-action WeChat pause strip.
- Connected results show a lightweight row with:
  `已加微信`, `客户拒绝`, `投诉`, `这是负责人`, `继续跟进`.
- No action leaves the safe follow-up default and never triggers redial.
- No call button for permanently blocked or won clients.

**Step 1: Write failing component/navigation tests**

Test permissions, online gating, 60-second strip, one-click outcome and hidden
dial entry after permanent block.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/app/crm-call-console.test.tsx src/tests/app/crm-call-console-navigation.test.tsx`

**Step 3: Implement server-rendered shell and client controls**

Use existing design tokens, `PageHeader`, `Panel`, buttons and dialogs.

**Step 4: Run — confirm GREEN**

Run focused tests, `npm run lint` and `npm run typecheck`.

**Step 5: Commit**

`git commit -m "feat: add desktop dialer console"`

## Task 8: Scaffold the Capacitor Android companion

**Files:**
- Modify: `package.json`, `package-lock.json`
- Create: `capacitor.config.ts`
- Create: `android/` generated Capacitor project
- Create: `src/mobile/dialer/` static companion shell if required by Capacitor
- Create: `docs/deploy/ANDROID-DIALER.md`

**Behaviour:**
- Add Capacitor 7-compatible dependencies supported by the installed Node version.
- Android application id: `cn.hlhlawyer.lawlink.dialer`.
- App name: `LawLink 外呼`.
- Permissions: `CALL_PHONE`, `READ_PHONE_STATE`, `READ_CALL_LOG`,
  `POST_NOTIFICATIONS`, `SYSTEM_ALERT_WINDOW`, `FOREGROUND_SERVICE`,
  `FOREGROUND_SERVICE_SPECIAL_USE`, `INTERNET`.
- Android 10+ must let the user explicitly enable overlay-backed background
  dialing so `ACTION_CALL` can be launched while the salesperson is on the
  desktop console. The app does not draw overlays.
- Do not request the default phone-app role. Use a `specialUse` foreground
  service for user-started controlled dialing. `READ_CALL_LOG` is optional
  exact-result capability and requires MDM/installer allowlisting; without it,
  return technical `UNKNOWN` while keeping the dialing and manual pause flow
  available; do not infer a connected call from ringing state.
- No contacts/SMS permission.
- Default SIM is used; no attempt to select SIM silently.
- Document internal signing, upgrade and device permission setup.

**Step 1: Write a failing Android contract test**

Assert Gradle files, manifest permissions, application ID and absence of
contacts/SMS permissions.

**Step 2: Run — confirm RED**

`npx vitest run src/tests/lib/android-dialer-contract.test.ts`

**Step 3: Scaffold Capacitor and add Android**

Keep generated files in `android/`; do not introduce a second React app.

**Step 4: Run — confirm GREEN**

`npx vitest run src/tests/lib/android-dialer-contract.test.ts`

`npx tsc --noEmit`

Expected APK build: run on the configured JDK 21 / Android SDK 35 host.

**Step 5: Commit**

`git commit -m "feat: scaffold android dialer companion"`

## Task 9: Implement Kotlin pairing, foreground service and dialing

**Files:**
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt`
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt`
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt`
- Create: `android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/CallLogMatcher.kt`
- Create: `android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallLogMatcherTest.kt`
- Modify: `android/app/src/main/AndroidManifest.xml`

**Behaviour:**
- Store long-lived pairing token in EncryptedSharedPreferences.
- Foreground service polls commands with heartbeat/backoff.
- Use `ACTION_CALL` only for validated `tel:` numbers.
- Report ACK/RECEIVED, DIALING, CALL_ENDED and COMPLETED in the server-enforced
  order. Do not infer a connected call from non-idle telephony state.
- After call end, find exactly one outgoing row matching normalized number and
  attempt time window; never upload unrelated rows.
- Classify `0` seconds as NO_ANSWER, `<10` as SHORT_CALL, `>=10` as CONNECTED.
- If no matching row, send UNKNOWN and do not auto-retry.
- Without `READ_CALL_LOG`, wait for the call to return idle, send UNKNOWN and
  never infer a connected call from ring state.
- Revoked device, permission loss, invalid token and app upgrade all fail closed.

**Step 1: Write failing Kotlin matcher tests**

Cover matching, duplicate rows, time-window exclusion, extension, dual-SIM and
unknown result.

**Step 2: Run — confirm RED**

`android\\gradlew.bat :app:testDebugUnitTest`

Expected: task/function missing. If Android SDK is absent, record the exact
environment error and continue only after the pure Kotlin test is runnable on a
build host.

**Step 3: Implement the minimal service and plugin**

No recording, speakerphone automation or background UI injection.

**Step 4: Run — confirm GREEN**

Run Kotlin unit tests on an Android SDK host and `:app:assembleDebug`.

**Step 5: Commit**

`git commit -m "feat: implement android dialer service"`

## Task 10: Add integration, concurrency and end-to-end simulation tests

**Files:**
- Create: `src/tests/integration/crm-dialer.postgres.test.ts`
- Create: `scripts/verify-crm-dialer-flow.ts`
- Modify: `.github/workflows/ci.yml` only if a dedicated isolation service is required
- Create: `docs/verification/2026-12-05-crm-dialer-phase1.md`

**Scenarios:**
- Two sessions request same company concurrently: one gets command, one skips.
- Two numbers of same company cannot dial simultaneously.
- Permanent intake/won block beats temporary expiry.
- A 60-second unverified call never auto-pauses; a long `UNKNOWN` or ring-only
  call remains active. Confirmed CallLog `CONNECTED` may pause after completion.
- WeChat added blocks company 14 days.
- Refusal blocks company 90 days.
- Complaint, won and intake matches are permanent.
- Fixed lines never appear.
- A device token cannot read another user’s command.
- The returned phone never appears in logs or audit detail.

**Production migration lock preflight:**

The dialer migrations add unique indexes to existing tables. Task 2 adds
composite unique indexes to `Contact` and `SalesLead`; the Task 5 hardening
migration adds a partial unique index to `CrmOperationReceipt`. Plain
`CREATE UNIQUE INDEX` can hold write-blocking locks for the duration of the
build on production-sized tables; `lock_timeout` does not shorten the scan
after the lock is acquired. Task 10 and the release handoff must record row
counts and bloat for all three tables, rehearse the migrations on a
production-sized clone, define the maintenance window and lock timeout, and
decide whether separately approved concurrent-index migrations are required.
Do not change either migration's execution method until that handoff review.

**Step 1: Write failing PostgreSQL/E2E tests**

Use isolated schemas and synthetic data only.

**Step 2: Run — confirm RED**

Run the dedicated test runner against the local `.pg0` instance.

**Step 3: Fix all integration gaps using the systematic-debugging skill**

Do not weaken tests or skip concurrency constraints.

**Step 4: Run — confirm GREEN**

Run focused PostgreSQL tests, full Vitest, typecheck, lint, Prisma validation
and production build.

**Step 5: Commit**

`git commit -m "test: verify desktop dialer phase one"`

## Task 11: Final cross-review and release handoff

**Files:**
- Modify: `docs/verification/2026-12-05-crm-dialer-phase1.md`
- Create: `docs/plans/2026-12-05-crm-dialer-phase2.md`

**Required evidence:**
- Git SHA and diff summary.
- CI/local gate results.
- Android SDK/APK status and missing prerequisites.
- Device pairing steps.
- Test phone matrix template.
- Known limits: phone must stay online; no recording; no iPhone; no fixed lines.
- Rollback: disable setting and revoke devices without schema rollback.
- Contact/SalesLead composite unique-index and CrmOperationReceipt partial
  unique-index lock assessments, with an approved production maintenance
  procedure for each existing table.
- Production remains untouched until a separate deploy instruction.

**Step 1: Dispatch overall spec reviewer**

Review against the design and every approved rule.

**Step 2: Dispatch overall code-quality reviewer**

Require approval or list Critical/Important findings.

**Step 3: Resolve findings with tests**

Repeat the two reviews until approved.

**Step 4: Final gates**

`npx vitest run`

`npm run test:crm-customer-entry-postgres`

Run the new dedicated dialer PostgreSQL runner.

`npm run typecheck`

`npm run lint`

`npm run prisma:validate`

`npm run build`

**Step 5: Commit handoff**

`git commit -m "docs: prepare desktop dialer phase one handoff"`

