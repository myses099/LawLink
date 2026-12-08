const PAIRING_PAYLOAD_PATTERN =
  /^lawlink-pair:v1:([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{24})$/;

export const PAIRING_QR_FORMAT = "QR_CODE";

// This path uses the plugin's local ML Kit camera stream only. It never
// invokes the Google Play Services ready-to-use scanner.
export function parsePairingPayload(rawValue) {
  if (typeof rawValue !== "string") return null;
  const match = PAIRING_PAYLOAD_PATTERN.exec(rawValue);
  return match?.[1] ?? null;
}

export function pairingScanBlockedReason(status) {
  if (!status || typeof status !== "object") return "status-unknown";
  if (
    typeof status.paired !== "boolean" ||
    typeof status.serviceRunning !== "boolean"
  ) {
    return "status-unknown";
  }
  if (
    status.localStateAvailable !== true ||
    status.localStateErrorCode
  ) {
    return "local-state-error";
  }
  if (status.pendingDeviceRevocation) return "pending-revocation";
  if (status.paired !== false) return "paired";
  if (status.serviceRunning === true) return "service-active";
  return null;
}

function cameraPermissionGranted(permission) {
  return permission === "granted" || permission === "limited";
}

function safeCallback(callbacks, name, ...args) {
  try {
    callbacks?.[name]?.(...args);
  } catch {
    // UI callbacks must not strand the scanner lifecycle.
  }
}

export class PairingScannerController {
  constructor({
    scanner,
    nativePair,
    getStatus,
    refreshStatus,
    callbacks,
  }) {
    this.scanner = scanner;
    this.nativePair = nativePair;
    this.getStatus = getStatus;
    this.refreshStatus = refreshStatus;
    this.callbacks = callbacks ?? {};
    this.scanSessionId = 0;
    this.scanEpoch = 0;
    this.scanBusy = false;
    this.session = null;
  }

  isBusy() {
    return this.scanBusy;
  }

  async start() {
    if (this.scanBusy) return false;
    const blockedReason = pairingScanBlockedReason(this.getStatus?.());
    if (blockedReason) {
      safeCallback(this.callbacks, "onBlocked", blockedReason);
      return false;
    }
    const scanner = this.scanner?.();
    if (!scanner || typeof this.nativePair !== "function") {
      safeCallback(this.callbacks, "onUnavailable");
      return false;
    }

    this.scanSessionId += 1;
    this.scanEpoch += 1;
    const session = {
      id: this.scanSessionId,
      epoch: this.scanEpoch,
      scanner,
      barcodeListener: null,
      errorListener: null,
      barcodeListenerRemoved: false,
      errorListenerRemoved: false,
      cameraUiVisible: false,
      cameraAttempted: false,
      cameraStopped: false,
      cameraStopQueued: false,
      baseCleanupQueued: false,
      cleanupPromise: Promise.resolve(),
      openPromise: null,
      openPending: true,
      scanned: false,
      pairing: false,
      closedReason: null,
      refreshPromise: null,
      released: false,
      endNotified: false,
    };
    this.session = session;
    this.scanBusy = true;
    safeCallback(this.callbacks, "onBusyChange", true, session.id);

    session.openPromise = Promise.resolve().then(() =>
      this.openSession(session),
    );
    return session.openPromise;
  }

  async cancel(reason = "cancelled") {
    const session = this.session;
    if (!session || session.scanned || session.pairing) return false;

    this.scanEpoch += 1;
    this.session = null;
    session.closedReason = reason;
    await this.cleanupSession(session, { stopCamera: true });
    this.notifySessionEnd(session, reason);

    if (session.openPending && session.openPromise) {
      await session.openPromise.catch(() => undefined);
      return true;
    }
    if (!session.released) {
      await this.refreshForSession(session);
      await this.releaseSession(session, reason);
    }
    return true;
  }

  async openSession(session) {
    const scanner = session.scanner;
    try {
      safeCallback(
        this.callbacks,
        "onProgress",
        "permissions",
        session.id,
      );
      safeCallback(
        this.callbacks,
        "onCameraPermissionGuidance",
        false,
        session.id,
      );
      const initial = await scanner.checkPermissions();
      let cameraPermission = initial?.camera;
      if (!cameraPermissionGranted(cameraPermission)) {
        const requested = await scanner.requestPermissions();
        cameraPermission = requested?.camera;
      }
      if (!this.isCurrent(session)) return false;
      if (!cameraPermissionGranted(cameraPermission)) {
        safeCallback(
          this.callbacks,
          "onCameraPermissionGuidance",
          true,
          session.id,
        );
        safeCallback(
          this.callbacks,
          "onPermissionDenied",
          session.id,
        );
        session.closedReason = "permission-denied";
        await this.cleanupSession(session, { stopCamera: false });
        return false;
      }

      session.cameraUiVisible = true;
      safeCallback(this.callbacks, "onCameraVisible", true, session.id);
      session.barcodeListener = await scanner.addListener(
        "barcodesScanned",
        (event) => {
          void this.handleBarcodesScanned(session, event);
        },
      );
      if (!this.isCurrent(session)) {
        await this.removeListener(session, "barcodeListener");
        return false;
      }

      session.errorListener = await scanner.addListener(
        "scanError",
        (event) => {
          void this.handleScanError(session, event);
        },
      );
      if (!this.isCurrent(session)) {
        await this.removeListener(session, "errorListener");
        return false;
      }

      session.cameraAttempted = true;
      safeCallback(this.callbacks, "onProgress", "starting", session.id);
      await scanner.startScan({
        formats: [PAIRING_QR_FORMAT],
      });
      if (!this.isCurrent(session)) {
        await this.queueStopCamera(session, { force: true });
        return false;
      }
      safeCallback(this.callbacks, "onProgress", "scanning", session.id);
      return true;
    } catch (error) {
      if (this.isCurrent(session)) {
        session.closedReason = "start-error";
        await this.cleanupSession(session, { stopCamera: true });
        safeCallback(
          this.callbacks,
          "onScanError",
          error?.message || "无法启动扫码相机",
          session.id,
        );
      }
      return false;
    } finally {
      session.openPending = false;
      if (
        !this.isCurrent(session) &&
        session.closedReason
      ) {
        await this.cleanupSession(session, { stopCamera: true });
        await this.releaseSession(session, session.closedReason);
      } else if (session.closedReason === "permission-denied") {
        await this.releaseSession(session, session.closedReason);
      } else if (session.closedReason === "start-error") {
        await this.refreshForSession(session);
        await this.releaseSession(session, session.closedReason);
      }
    }
  }

  async handleBarcodesScanned(session, event) {
    if (
      !this.scanBusy ||
      !this.isCurrent(session) ||
      session.scanned ||
      session.pairing
    ) {
      return;
    }
    const barcodes = Array.isArray(event?.barcodes)
      ? event.barcodes
      : event?.barcode
        ? [event.barcode]
        : [];
    let scannedToken = null;
    let sawQrCode = false;
    for (const barcode of barcodes) {
      if (barcode?.format !== PAIRING_QR_FORMAT) continue;
      sawQrCode = true;
      scannedToken = parsePairingPayload(barcode?.rawValue);
      if (scannedToken) break;
    }
    if (!scannedToken) {
      if (sawQrCode) {
        safeCallback(
          this.callbacks,
          "onInvalidPayload",
          session.id,
        );
      }
      return;
    }

    session.scanned = true;
    session.pairing = true;
    await this.cleanupSession(session, { stopCamera: true });
    try {
      const result = await this.nativePair(scannedToken);
      safeCallback(
        this.callbacks,
        "onPairSuccess",
        result,
        session.id,
      );
      await this.refreshForSession(session);
      await this.releaseSession(session, "paired");
    } catch (error) {
      safeCallback(
        this.callbacks,
        "onPairError",
        error,
        session.id,
      );
      await this.refreshForSession(session);
      await this.releaseSession(session, "pair-error");
    }
  }

  async handleScanError(session, event) {
    if (
      !this.scanBusy ||
      !this.isCurrent(session) ||
      session.scanned ||
      session.pairing
    ) {
      return;
    }
    this.scanEpoch += 1;
    this.session = null;
    session.closedReason = "scan-error";
    await this.cleanupSession(session, { stopCamera: true });
    safeCallback(
      this.callbacks,
      "onScanError",
      typeof event?.message === "string" && event.message
        ? event.message
        : "扫码失败",
      session.id,
    );
    await this.refreshForSession(session);
    await this.releaseSession(session, "scan-error");
  }

  isCurrent(session) {
    return (
      this.session === session &&
      this.scanEpoch === session.epoch
    );
  }

  cleanupSession(session, { stopCamera }) {
    if (!session.baseCleanupQueued) {
      session.baseCleanupQueued = true;
      this.enqueueCleanup(session, async () => {
        await this.removeListener(session, "barcodeListener");
        await this.removeListener(session, "errorListener");
        if (session.cameraUiVisible) {
          session.cameraUiVisible = false;
          safeCallback(
            this.callbacks,
            "onCameraVisible",
            false,
            session.id,
          );
        }
      });
    }
    if (stopCamera) {
      this.queueStopCamera(session, { force: false });
    }
    return session.cleanupPromise;
  }

  async removeListener(session, key) {
    const removedKey =
      key === "barcodeListener"
        ? "barcodeListenerRemoved"
        : "errorListenerRemoved";
    if (session[removedKey]) return;
    const listener = session[key];
    if (!listener) return;
    session[key] = null;
    session[removedKey] = true;
    try {
      await listener.remove();
    } catch {
      // The native listener may already be gone during WebView teardown.
    }
  }

  queueStopCamera(session, { force }) {
    if (!session.cameraAttempted) return session.cleanupPromise;
    if (!force && session.cameraStopQueued) {
      return session.cleanupPromise;
    }
    session.cameraStopQueued = true;
    return this.enqueueCleanup(session, async () => {
      session.cameraStopped = false;
      try {
        await session.scanner.stopScan();
      } catch {
        // Permission refusal and repeated cleanup can make stopScan a no-op.
      } finally {
        session.cameraStopped = true;
      }
    });
  }

  enqueueCleanup(session, step) {
    const next = session.cleanupPromise.then(step, step);
    session.cleanupPromise = next.catch(() => undefined);
    return session.cleanupPromise;
  }

  refreshForSession(session) {
    if (session.refreshPromise) return session.refreshPromise;
    session.refreshPromise = Promise.resolve()
      .then(() => this.refreshStatus?.())
      .catch(() => undefined);
    return session.refreshPromise;
  }

  async releaseSession(session, reason) {
    if (session.released) return;
    await this.cleanupSession(session, { stopCamera: true });
    if (session.released) return;
    session.released = true;
    if (this.session === session) {
      this.scanEpoch += 1;
      this.session = null;
    }
    this.scanBusy = false;
    this.notifySessionEnd(session, reason);
    safeCallback(this.callbacks, "onBusyChange", false, session.id);
    safeCallback(this.callbacks, "onFocusReturn", reason, session.id);
  }

  notifySessionEnd(session, reason) {
    if (session.endNotified) return;
    session.endNotified = true;
    safeCallback(this.callbacks, "onSessionEnd", reason, session.id);
  }
}
