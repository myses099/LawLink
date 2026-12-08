import { describe, expect, it, vi } from "vitest";
import {
  PairingScannerController,
  pairingScanBlockedReason,
  parsePairingPayload,
} from "../../mobile/dialer/pairing-scan.js";

const VALID_TOKEN = "ABCDEFGHJKLMNPQRSTUVWXYZ";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

function readyStatus() {
  return {
    localStateAvailable: true,
    localStateErrorCode: null,
    paired: false,
    serviceRunning: false,
    pendingDeviceRevocation: null,
  };
}

function harness(options: {
  status?: unknown;
  pairResult?: unknown;
} = {}) {
  let status =
    options.status !== undefined ? options.status : readyStatus();
  const barcodeListeners: Array<(event: unknown) => void> = [];
  const scanErrorListeners: Array<(event: unknown) => void> = [];
  const events: string[] = [];
  const pairResults = deferred<unknown>();
  const refreshResults = deferred<void>();
  let pairCalls = 0;
  let refreshCalls = 0;

  const barcodeListener = {
    remove: vi.fn(async () => {
      events.push("barcode-listener-remove");
    }),
  };
  const errorListener = {
    remove: vi.fn(async () => {
      events.push("error-listener-remove");
    }),
  };
  const scanner = {
    checkPermissions: vi.fn(async () => ({ camera: "granted" })),
    requestPermissions: vi.fn(async () => ({ camera: "granted" })),
    addListener: vi.fn(
      async (
        name: string,
        listener: (event: unknown) => void,
      ) => {
        if (name === "barcodesScanned") {
          barcodeListeners.push(listener);
          return barcodeListener;
        }
        if (name === "scanError") {
          scanErrorListeners.push(listener);
          return errorListener;
        }
        throw new Error(`unexpected listener ${name}`);
      },
    ),
    startScan: vi.fn(async () => {
      events.push("startScan");
    }),
    stopScan: vi.fn(async () => {
      events.push("stopScan");
    }),
    openSettings: vi.fn(async () => undefined),
  };
  const callbacks = {
    onBusyChange: vi.fn((busy: boolean) => {
      events.push(`busy:${busy}`);
    }),
    onCameraVisible: vi.fn((visible: boolean) => {
      events.push(`camera:${visible}`);
    }),
    onCameraPermissionGuidance: vi.fn(),
    onPermissionDenied: vi.fn(),
    onInvalidPayload: vi.fn(),
    onScanError: vi.fn(),
    onPairSuccess: vi.fn(),
    onPairError: vi.fn(),
    onBlocked: vi.fn(),
    onSessionEnd: vi.fn(),
    onFocusReturn: vi.fn(),
  };

  const controller = new PairingScannerController({
    scanner: () => scanner,
    nativePair: async () => {
      pairCalls += 1;
      events.push("pair");
      if (options.pairResult !== undefined) return options.pairResult;
      return pairResults.promise;
    },
    getStatus: () => status,
    refreshStatus: async () => {
      refreshCalls += 1;
      events.push("refresh");
      await refreshResults.promise;
    },
    callbacks,
  });

  return {
    controller,
    scanner,
    callbacks,
    events,
    pairResults,
    refreshResults,
    barcodeListener,
    errorListener,
    get pairCalls() {
      return pairCalls;
    },
    get refreshCalls() {
      return refreshCalls;
    },
    setStatus(next: unknown) {
      status = next;
    },
    emitBarcodes(barcodes: Array<{ format: string; rawValue: string }>) {
      for (const listener of barcodeListeners) {
        listener({ barcodes });
      }
    },
    emitScanError(message: string) {
      for (const listener of scanErrorListeners) {
        listener({ message });
      }
    },
  };
}

describe("手机扫码会话状态机", () => {
  it("状态未知、加载失败或本地异常时 fail-closed，仅明确未绑定才允许", async () => {
    expect(pairingScanBlockedReason(null)).toBe("status-unknown");
    expect(pairingScanBlockedReason({})).toBe("status-unknown");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: "false",
      }),
    ).toBe("status-unknown");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: false,
        localStateErrorCode: "LOCAL_STATE_UNAVAILABLE",
        paired: false,
        serviceRunning: false,
      }),
    ).toBe("local-state-error");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: false,
        serviceRunning: false,
        pendingDeviceRevocation: {},
      }),
    ).toBe("pending-revocation");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: false,
        serviceRunning: true,
      }),
    ).toBe("service-active");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: true,
        serviceRunning: false,
      }),
    ).toBe("paired");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: false,
      }),
    ).toBe("status-unknown");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: false,
        serviceRunning: "false",
      }),
    ).toBe("status-unknown");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: false,
        serviceRunning: false,
      }),
    ).toBeNull();

    for (const status of [
      null,
      {},
      {
        localStateAvailable: false,
        localStateErrorCode: "LOCAL_STATE_UNAVAILABLE",
        paired: false,
        serviceRunning: false,
      },
    ]) {
      const testHarness = harness({ status });
      await expect(testHarness.controller.start()).resolves.toBe(false);
      expect(testHarness.scanner.checkPermissions).not.toHaveBeenCalled();
      expect(testHarness.controller.isBusy()).toBe(false);
    }
  });

  it("仅请求 QR_CODE，忽略非 QR 和非法载荷并继续当前会话", async () => {
    const testHarness = harness();
    await expect(testHarness.controller.start()).resolves.toBe(true);

    expect(testHarness.scanner.startScan).toHaveBeenCalledWith({
      formats: ["QR_CODE"],
    });
    expect(testHarness.controller.isBusy()).toBe(true);

    testHarness.emitBarcodes([
      { format: "CODE_128", rawValue: `lawlink-pair:v1:${VALID_TOKEN}` },
    ]);
    await flush();
    expect(testHarness.pairCalls).toBe(0);
    expect(testHarness.scanner.stopScan).not.toHaveBeenCalled();
    expect(testHarness.callbacks.onInvalidPayload).not.toHaveBeenCalled();

    testHarness.emitBarcodes([
      { format: "QR_CODE", rawValue: "https://example.test/not-a-pairing-qr" },
    ]);
    await flush();
    expect(testHarness.pairCalls).toBe(0);
    expect(testHarness.scanner.stopScan).not.toHaveBeenCalled();
    expect(testHarness.callbacks.onInvalidPayload).toHaveBeenCalledTimes(1);

    testHarness.emitBarcodes([
      { format: "QR_CODE", rawValue: `lawlink-pair:v1:${VALID_TOKEN}` },
    ]);
    await vi.waitFor(() => expect(testHarness.pairCalls).toBe(1));
    expect(testHarness.scanner.stopScan).toHaveBeenCalledTimes(1);
    expect(testHarness.pairCalls).toBe(1);
  });

  it("延迟 remove/stop、pair 和 refresh 期间始终 busy，不能二次启动", async () => {
    const testHarness = harness();
    const removeGate = deferred<void>();
    const stopGate = deferred<void>();
    testHarness.barcodeListener.remove.mockImplementation(async () => {
      testHarness.events.push("barcode-listener-remove:wait");
      await removeGate.promise;
    });
    testHarness.scanner.stopScan.mockImplementation(async () => {
      testHarness.events.push("stopScan:wait");
      await stopGate.promise;
    });

    await testHarness.controller.start();
    testHarness.emitBarcodes([
      { format: "QR_CODE", rawValue: `lawlink-pair:v1:${VALID_TOKEN}` },
    ]);
    await flush();

    await expect(testHarness.controller.start()).resolves.toBe(false);
    expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(1);
    expect(testHarness.pairCalls).toBe(0);
    expect(testHarness.controller.isBusy()).toBe(true);

    removeGate.resolve();
    await flush();
    await expect(testHarness.controller.start()).resolves.toBe(false);
    expect(testHarness.pairCalls).toBe(0);

    stopGate.resolve();
    await flush();
    await flush();
    expect(testHarness.pairCalls).toBe(1);
    expect(testHarness.refreshCalls).toBe(0);
    await expect(testHarness.controller.start()).resolves.toBe(false);

    testHarness.pairResults.resolve({ deviceName: "销售手机" });
    await flush();
    await flush();
    expect(testHarness.refreshCalls).toBe(1);
    expect(testHarness.controller.isBusy()).toBe(true);
    await expect(testHarness.controller.start()).resolves.toBe(false);

    testHarness.refreshResults.resolve();
    await flush();
    await flush();
    expect(testHarness.controller.isBusy()).toBe(false);
  });

  it("同一事件只接受一个有效二维码，绑定 busy 时不会重复 pair", async () => {
    const testHarness = harness();
    await testHarness.controller.start();
    const valid = {
      format: "QR_CODE",
      rawValue: `lawlink-pair:v1:${VALID_TOKEN}`,
    };

    testHarness.emitBarcodes([valid]);
    testHarness.emitBarcodes([valid]);
    await vi.waitFor(() => expect(testHarness.pairCalls).toBe(1));
    expect(testHarness.pairCalls).toBe(1);
    expect(testHarness.scanner.stopScan).toHaveBeenCalledTimes(1);
  });

  it("取消会清理自有 listener/camera，延迟拒绝的旧 startScan 不覆盖取消状态", async () => {
    const testHarness = harness();
    const startGate = deferred<void>();
    testHarness.scanner.startScan.mockImplementation(async () => {
      testHarness.events.push("startScan:wait");
      await startGate.promise;
    });

    const firstStart = testHarness.controller.start();
    await flush();
    await flush();
    expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(1);

    const cancelPromise = testHarness.controller.cancel(
      "visibilitychange",
    );
    await flush();
    expect(testHarness.controller.isBusy()).toBe(true);
    await expect(testHarness.controller.start()).resolves.toBe(false);
    expect(testHarness.barcodeListener.remove).toHaveBeenCalledTimes(1);
    expect(testHarness.errorListener.remove).toHaveBeenCalledTimes(1);
    expect(testHarness.scanner.stopScan).toHaveBeenCalledTimes(1);
    expect(testHarness.callbacks.onCameraVisible).toHaveBeenLastCalledWith(
      false,
      1,
    );

    const scanError = new Error("late start rejection");
    startGate.reject(scanError);
    await cancelPromise;
    await firstStart;
    await flush();

    expect(testHarness.callbacks.onScanError).not.toHaveBeenCalled();
    expect(testHarness.callbacks.onSessionEnd).toHaveBeenCalledWith(
      "visibilitychange",
      1,
    );
    expect(testHarness.callbacks.onFocusReturn).toHaveBeenCalledWith(
      "visibilitychange",
      1,
    );
    expect(testHarness.controller.isBusy()).toBe(false);

    testHarness.scanner.startScan.mockResolvedValueOnce(undefined);
    await expect(testHarness.controller.start()).resolves.toBe(true);
    expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(2);
  });

  it("延迟 startScan resolve 和首次 stopScan 时 cleanup barrier 完成后才释放", async () => {
    const testHarness = harness();
    const startGate = deferred<void>();
    const firstStopGate = deferred<void>();
    let stopCalls = 0;
    testHarness.scanner.startScan.mockImplementation(async () => {
      testHarness.events.push("startScan:wait");
      await startGate.promise;
    });
    testHarness.scanner.stopScan.mockImplementation(async () => {
      stopCalls += 1;
      testHarness.events.push(`stopScan:${stopCalls}`);
      if (stopCalls === 1) {
        await firstStopGate.promise;
      }
    });

    const firstStart = testHarness.controller.start();
    await vi.waitFor(() =>
      expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(1),
    );
    let cancelSettled = false;
    const cancelPromise = testHarness.controller
      .cancel("cancel")
      .then(() => {
        cancelSettled = true;
      });
    await flush();

    expect(cancelSettled).toBe(false);
    expect(testHarness.controller.isBusy()).toBe(true);
    await expect(testHarness.controller.start()).resolves.toBe(false);
    expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(1);

    startGate.resolve();
    await flush();
    await flush();
    expect(cancelSettled).toBe(false);
    expect(testHarness.controller.isBusy()).toBe(true);
    expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(1);

    firstStopGate.resolve();
    await cancelPromise;
    await firstStart;
    expect(testHarness.controller.isBusy()).toBe(false);
    expect(stopCalls).toBeGreaterThanOrEqual(2);

    await expect(testHarness.controller.start()).resolves.toBe(true);
    expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(2);
  });

  it("相机权限拒绝显示指引且不启动 listener/camera", async () => {
    const testHarness = harness();
    testHarness.scanner.checkPermissions.mockResolvedValue({
      camera: "prompt",
    });
    testHarness.scanner.requestPermissions.mockResolvedValue({
      camera: "denied",
    });

    await expect(testHarness.controller.start()).resolves.toBe(false);
    expect(testHarness.callbacks.onPermissionDenied).toHaveBeenCalledTimes(1);
    expect(testHarness.scanner.addListener).not.toHaveBeenCalled();
    expect(testHarness.scanner.startScan).not.toHaveBeenCalled();
    expect(testHarness.controller.isBusy()).toBe(false);
  });

  it("jsdom 中权限拒绝后再次授权会隐藏黄色提示并只启动一次", async () => {
    const testHarness = harness();
    const guidance = document.createElement("section");
    guidance.hidden = true;
    testHarness.callbacks.onCameraPermissionGuidance.mockImplementation(
      (visible: boolean) => {
        guidance.hidden = !visible;
      },
    );
    testHarness.scanner.checkPermissions.mockResolvedValue({
      camera: "prompt",
    });
    testHarness.scanner.requestPermissions
      .mockResolvedValueOnce({ camera: "denied" })
      .mockResolvedValueOnce({ camera: "granted" });

    await expect(testHarness.controller.start()).resolves.toBe(false);
    expect(guidance.hidden).toBe(false);
    expect(testHarness.scanner.startScan).not.toHaveBeenCalled();

    await expect(testHarness.controller.start()).resolves.toBe(true);
    expect(guidance.hidden).toBe(true);
    expect(testHarness.scanner.startScan).toHaveBeenCalledTimes(1);
  });

  it("startScan 拒绝和 scanError 事件都会清理并释放 busy", async () => {
    const startFailure = harness();
    startFailure.scanner.startScan.mockRejectedValueOnce(
      new Error("camera unavailable"),
    );
    const startPromise = startFailure.controller.start();
    await vi.waitFor(() =>
      expect(startFailure.callbacks.onScanError).toHaveBeenCalledWith(
        "camera unavailable",
        1,
      ),
    );
    startFailure.refreshResults.resolve();
    await expect(startPromise).resolves.toBe(false);
    expect(startFailure.barcodeListener.remove).toHaveBeenCalledTimes(1);
    expect(startFailure.errorListener.remove).toHaveBeenCalledTimes(1);
    expect(startFailure.scanner.stopScan).toHaveBeenCalledTimes(1);
    expect(startFailure.controller.isBusy()).toBe(false);

    const eventFailure = harness();
    await eventFailure.controller.start();
    eventFailure.emitScanError("decode failed");
    await vi.waitFor(() =>
      expect(eventFailure.callbacks.onScanError).toHaveBeenCalledWith(
        "decode failed",
        1,
      ),
    );
    eventFailure.refreshResults.resolve();
    await vi.waitFor(() =>
      expect(eventFailure.controller.isBusy()).toBe(false),
    );
    expect(eventFailure.barcodeListener.remove).toHaveBeenCalledTimes(1);
    expect(eventFailure.errorListener.remove).toHaveBeenCalledTimes(1);
    expect(eventFailure.scanner.stopScan).toHaveBeenCalledTimes(1);
  });
});

describe("手机配对二维码字符集", () => {
  it("与服务端一致，排除 I/O/0/1", () => {
    for (const character of ["I", "O", "0", "1", "i", "o", "-", "_"]) {
      expect(
        parsePairingPayload(`lawlink-pair:v1:${character.repeat(24)}`),
      ).toBeNull();
    }
    expect(
      parsePairingPayload(`lawlink-pair:v1:${VALID_TOKEN}`),
    ).toBe(VALID_TOKEN);
  });
});
