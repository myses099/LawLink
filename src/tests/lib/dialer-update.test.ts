import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DIALER_UPDATE_APK_URL,
  DIALER_UPDATE_MANIFEST_URL,
  MAX_RELEASE_NOTES_LENGTH,
  checkForDialerUpdate,
  createDialerUpdateController,
  validateDialerUpdateManifest,
} from "../../mobile/dialer/update.js";

const SHA256 =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const VALID_MANIFEST = {
  versionCode: 4,
  versionName: "1.3",
  apkUrl: DIALER_UPDATE_APK_URL,
  sha256: SHA256,
  minSupportedVersionCode: 2,
  publishedAt: "2026-12-09T08:30:00+08:00",
  releaseNotes: "修复外呼稳定性并改进设备权限提示。",
};

function streamingResponse(
  payload: unknown,
  {
    redirected = false,
    url = DIALER_UPDATE_MANIFEST_URL,
    ok = true,
    status = 200,
    headers = {},
    chunks,
  }: {
    redirected?: boolean;
    url?: string;
    ok?: boolean;
    status?: number;
    headers?: Record<string, string>;
    chunks?: Uint8Array[];
  } = {},
) {
  const text =
    typeof payload === "string" ? payload : JSON.stringify(payload);
  const bodyChunks =
    chunks || [new TextEncoder().encode(text)];
  let index = 0;
  const cancel = vi.fn(async () => undefined);
  const releaseLock = vi.fn();
  const reader = {
    read: vi.fn(async () => {
      if (index >= bodyChunks.length) {
        return { done: true, value: undefined };
      }
      const value = bodyChunks[index];
      index += 1;
      return { done: false, value };
    }),
    cancel,
    releaseLock,
  };
  const textSpy = vi.fn(async () => {
    throw new Error("response.text must not be called");
  });
  return {
    response: {
      ok,
      status,
      redirected,
      url,
      headers: new Headers(headers),
      body: {
        getReader: () => reader,
        cancel,
      },
      text: textSpy,
    },
    reader,
    cancel,
    releaseLock,
    textSpy,
  };
}

function jsonResponse(
  payload: unknown,
  options: Parameters<typeof streamingResponse>[1] = {},
) {
  return streamingResponse(payload, {
    ...options,
    headers: new Headers({
      "content-type": "application/json",
      ...options.headers,
    }),
  }).response;
}

function updateElements() {
  document.body.innerHTML = `
    <section id="app-update-card" hidden>
      <span id="app-update-version"></span>
      <p id="app-update-notes"></p>
      <button id="download-update-button" type="button">下载并更新</button>
      <p id="app-update-message" role="status"></p>
    </section>
    <p id="app-update-diagnostic" hidden></p>
  `;
  return {
    card: document.querySelector<HTMLElement>("#app-update-card")!,
    version: document.querySelector<HTMLElement>("#app-update-version")!,
    notes: document.querySelector<HTMLElement>("#app-update-notes")!,
    button: document.querySelector<HTMLButtonElement>(
      "#download-update-button",
    )!,
    message: document.querySelector<HTMLElement>("#app-update-message")!,
    diagnostic: document.querySelector<HTMLElement>(
      "#app-update-diagnostic",
    )!,
  };
}

describe("Dialer App 更新清单", () => {
  it("固定使用正式站 HTTPS 清单和 APK 地址", () => {
    expect(DIALER_UPDATE_MANIFEST_URL).toBe(
      "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.json",
    );
    expect(DIALER_UPDATE_APK_URL).toBe(
      "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
    );
  });

  it("返回经过规范化且不可变的关键字段", () => {
    const manifest = validateDialerUpdateManifest({
      ...VALID_MANIFEST,
      versionName: "  1.3  ",
      releaseNotes: `  ${VALID_MANIFEST.releaseNotes}  `,
    });

    expect(manifest).toEqual(VALID_MANIFEST);
    expect(Object.isFrozen(manifest)).toBe(true);
  });

  it.each([
    ["HTTPS APK 地址", { apkUrl: "http://lawlink.hlhlawyer.cn/downloads/a.apk" }],
    [
      "同源 APK 地址",
      { apkUrl: "https://evil.example/downloads/a.apk" },
    ],
    [
      "路径穿越 APK 地址",
      {
        apkUrl:
          "https://lawlink.hlhlawyer.cn/downloads/%2e%2e/private.apk",
      },
    ],
    ["正整数 versionCode", { versionCode: 0 }],
    ["整数 versionCode", { versionCode: 4.5 }],
    ["非空 versionName", { versionName: "   " }],
    ["64 位小写 SHA256", { sha256: SHA256.toUpperCase() }],
    ["最短 SHA256", { sha256: SHA256.slice(1) }],
    ["有效最小兼容版本", { minSupportedVersionCode: 0 }],
    ["最小兼容版本不高于当前发布", { minSupportedVersionCode: 5 }],
    ["带时区 ISO 时间", { publishedAt: "2026-12-09T08:30:00" }],
    ["有效发布日期", { publishedAt: "not-a-date" }],
    ["releaseNotes 字符串", { releaseNotes: 123 }],
    [
      "releaseNotes 长度上限",
      { releaseNotes: "a".repeat(MAX_RELEASE_NOTES_LENGTH + 1) },
    ],
  ])("拒绝无效的%s", (_label, patch) => {
    expect(() =>
      validateDialerUpdateManifest({
        ...VALID_MANIFEST,
        ...patch,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: expect.stringMatching(/^INVALID_/),
      }),
    );
  });

  it("缺失任何必需字段都拒绝整个清单", () => {
    for (const field of Object.keys(VALID_MANIFEST)) {
      const candidate = { ...VALID_MANIFEST } as Record<string, unknown>;
      delete candidate[field];
      expect(() => validateDialerUpdateManifest(candidate)).toThrow();
    }
  });
});

describe("Dialer App 更新检查", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("使用固定清单地址发起不使用凭据的 GET 请求", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(VALID_MANIFEST));

    await checkForDialerUpdate({
      fetchImpl,
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      DIALER_UPDATE_MANIFEST_URL,
      expect.objectContaining({
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      }),
    );
  });

  it("仅在远端 versionCode 更高时返回更新", async () => {
    const newer = await checkForDialerUpdate({
      fetchImpl: async () => jsonResponse(VALID_MANIFEST),
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
    });
    expect(newer.status).toBe("update");
    expect(newer.manifest?.versionCode).toBe(4);

    for (const currentCode of [4, 5]) {
      const current = await checkForDialerUpdate({
        fetchImpl: async () => jsonResponse(VALID_MANIFEST),
        readCurrentVersion: async () => ({
          versionCode: currentCode,
          versionName: "1.3",
        }),
      });
      expect(current.status).toBe("current");
      expect(current.manifest).toBeNull();
    }
  });

  it("当前版本读取失败只返回安全诊断并保持主流程可用", async () => {
    const result = await checkForDialerUpdate({
      fetchImpl: vi.fn(),
      readCurrentVersion: async () => {
        throw new Error("token=secret-value server=internal");
      },
    });

    expect(result.status).toBe("unavailable");
    expect(result.manifest).toBeNull();
    expect(result.diagnostic).toEqual({
      code: "CURRENT_VERSION_UNAVAILABLE",
      message: "无法读取当前 App 版本，本次不检查更新。",
    });
    expect(JSON.stringify(result)).not.toContain("secret-value");
    expect(JSON.stringify(result)).not.toContain("server=internal");
  });

  it("HTTP 失败使用固定错误码，不读取 response.text", async () => {
    const streamed = streamingResponse("", {
      ok: false,
      status: 404,
    });
    const result = await checkForDialerUpdate({
      fetchImpl: async () => streamed.response,
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
    });

    expect(result.status).toBe("unavailable");
    expect(result.diagnostic?.code).toBe("UPDATE_HTTP");
    expect(streamed.cancel).toHaveBeenCalledTimes(1);
    expect(streamed.textSpy).not.toHaveBeenCalled();
  });

  it("拒绝重定向响应和 URL 被改写的响应", async () => {
    for (const response of [
      streamingResponse(VALID_MANIFEST, {
        redirected: true,
      }).response,
      streamingResponse(VALID_MANIFEST, {
        url: "https://evil.example/latest.json",
      }).response,
    ]) {
      const result = await checkForDialerUpdate({
        fetchImpl: async () => response,
        readCurrentVersion: async () => ({
          versionCode: 3,
          versionName: "1.2",
        }),
      });
      expect(result.status).toBe("unavailable");
      expect(result.diagnostic?.code).toBe("UPDATE_REDIRECT");
    }
  });

  it("真实 fetch 的 redirect TypeError 不虚构 UPDATE_REDIRECT", async () => {
    const result = await checkForDialerUpdate({
      fetchImpl: vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }) as typeof fetch,
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
    });

    expect(result.status).toBe("unavailable");
    expect(result.diagnostic?.code).toBe("UPDATE_NETWORK");
  });

  it("无 Content-Length 的清单超限流被取消并返回 UPDATE_MANIFEST_LENGTH", async () => {
    const streamed = streamingResponse(null, {
      chunks: [new Uint8Array(64 * 1024 + 1)],
    });
    const result = await checkForDialerUpdate({
      fetchImpl: async () => streamed.response,
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
    });

    expect(result.status).toBe("unavailable");
    expect(result.diagnostic?.code).toBe("UPDATE_MANIFEST_LENGTH");
    expect(streamed.cancel).toHaveBeenCalledTimes(1);
    expect(streamed.releaseLock).toHaveBeenCalledTimes(1);
    expect(streamed.textSpy).not.toHaveBeenCalled();
  });

  it("以实际流字节为准，不能因伪造压缩长度误拒绝", async () => {
    const result = await checkForDialerUpdate({
      fetchImpl: async () =>
        jsonResponse(VALID_MANIFEST, {
          headers: {
            "content-encoding": "gzip",
            "content-length": "9999999",
          },
        }),
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
    });

    expect(result.status).toBe("update");
    expect(result.diagnostic).toBeNull();
  });

  it("非法 UTF-8、非法 JSON 和模式错误都映射为 UPDATE_SCHEMA", async () => {
    const cases = [
      streamingResponse(null, {
        chunks: [new Uint8Array([0xff])],
      }).response,
      jsonResponse("{"),
      jsonResponse({ ...VALID_MANIFEST, sha256: "bad" }),
    ];

    for (const response of cases) {
      const result = await checkForDialerUpdate({
        fetchImpl: async () => response,
        readCurrentVersion: async () => ({
          versionCode: 3,
          versionName: "1.2",
        }),
      });
      expect(result.status).toBe("unavailable");
      expect(result.diagnostic?.code).toBe("UPDATE_SCHEMA");
    }
  });

  it("网络异常保留固定错误码且不泄漏底层异常文本", async () => {
    const result = await checkForDialerUpdate({
      fetchImpl: async () => {
        throw new Error("https://internal.example/?token=secret");
      },
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
    });

    expect(result.status).toBe("unavailable");
    expect(result.diagnostic?.code).toBe("UPDATE_NETWORK");
    expect(result.diagnostic?.message).toBe(
      "暂时无法检查 App 更新，稍后会自动重试。",
    );
    expect(JSON.stringify(result)).not.toContain("internal.example");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("永不返回的 fetch 由 AbortSignal 在超时后收敛为 UPDATE_TIMEOUT", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const pending = checkForDialerUpdate({
      fetchImpl: fetchImpl as typeof fetch,
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
      timeoutMillis: 50,
    });
    await vi.advanceTimersByTimeAsync(50);

    await expect(pending).resolves.toMatchObject({
      status: "unavailable",
      diagnostic: {
        code: "UPDATE_TIMEOUT",
      },
    });
  });

  it("响应流停滞时也由同一超时收敛为 UPDATE_TIMEOUT", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(async () => undefined);
    const releaseLock = vi.fn();
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) => {
        const reader = {
          read: vi.fn(
            () =>
              new Promise((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => {
                  reject(new DOMException("aborted", "AbortError"));
                });
              }),
          ),
          cancel,
          releaseLock,
        };
        return Promise.resolve({
          ok: true,
          status: 200,
          redirected: false,
          url: DIALER_UPDATE_MANIFEST_URL,
          headers: new Headers(),
          body: {
            getReader: () => reader,
            cancel,
          },
          text: vi.fn(),
        });
      },
    );
    const pending = checkForDialerUpdate({
      fetchImpl: fetchImpl as typeof fetch,
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
      timeoutMillis: 50,
    });
    await vi.advanceTimersByTimeAsync(50);

    await expect(pending).resolves.toMatchObject({
      status: "unavailable",
      diagnostic: {
        code: "UPDATE_TIMEOUT",
      },
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it("AbortController 缺失时用 Promise.race 超时失败关闭", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("AbortController", undefined);
    const pending = checkForDialerUpdate({
      fetchImpl: (() => new Promise(() => undefined)) as typeof fetch,
      readCurrentVersion: async () => ({
        versionCode: 3,
        versionName: "1.2",
      }),
      timeoutMillis: 50,
    });
    await vi.advanceTimersByTimeAsync(50);

    await expect(pending).resolves.toMatchObject({
      status: "unavailable",
      diagnostic: {
        code: "UPDATE_TIMEOUT",
      },
    });
  });

  it(
    "无 AbortController 且 fetch 后 reader 永久挂起时整体超时",
    async () => {
      vi.useFakeTimers();
      vi.stubGlobal("AbortController", undefined);
      const cancel = vi.fn(async () => undefined);
      const releaseLock = vi.fn();
      const fetchImpl = vi.fn(async () => ({
        ok: true,
        status: 200,
        redirected: false,
        url: DIALER_UPDATE_MANIFEST_URL,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: vi.fn(() => new Promise(() => undefined)),
            cancel,
            releaseLock,
          }),
          cancel,
        },
        text: vi.fn(),
      }));
      const pending = checkForDialerUpdate({
        fetchImpl: fetchImpl as typeof fetch,
        readCurrentVersion: async () => ({
          versionCode: 3,
          versionName: "1.2",
        }),
        timeoutMillis: 50,
      });
      await vi.advanceTimersByTimeAsync(50);

      await expect(pending).resolves.toMatchObject({
        status: "unavailable",
        diagnostic: {
          code: "UPDATE_TIMEOUT",
        },
      });
    },
    500,
  );
});

describe("Dialer App 更新提示卡", () => {
  it("初始不显示，检查到新版本后才显示版本和说明", async () => {
    const elements = updateElements();
    const controller = createDialerUpdateController({
      elements,
      check: async () => ({
        status: "update",
        currentVersion: { versionCode: 3, versionName: "1.2" },
        manifest: validateDialerUpdateManifest(VALID_MANIFEST),
        diagnostic: null,
      }),
      installUpdate: vi.fn(),
    });

    expect(elements.card.hidden).toBe(true);
    const started = controller.start();
    expect(started).toBeUndefined();
    expect(elements.card.hidden).toBe(true);

    await vi.waitFor(() => expect(elements.card.hidden).toBe(false));
    expect(elements.version.textContent).toContain("1.3");
    expect(elements.version.textContent).toContain("4");
    expect(elements.notes.textContent).toBe(
      VALID_MANIFEST.releaseNotes,
    );
    expect(elements.button.disabled).toBe(false);
  });

  it("无更新时隐藏提示卡，检查失败只显示固定安全诊断", async () => {
    const elements = updateElements();
    const currentController = createDialerUpdateController({
      elements,
      check: async () => ({
        status: "current",
        currentVersion: { versionCode: 4, versionName: "1.3" },
        manifest: null,
        diagnostic: null,
      }),
      installUpdate: vi.fn(),
    });
    await currentController.refresh();
    expect(elements.card.hidden).toBe(true);
    expect(elements.diagnostic.hidden).toBe(true);

    const failingController = createDialerUpdateController({
      elements,
      check: async () => ({
        status: "unavailable",
        currentVersion: null,
        manifest: null,
        diagnostic: {
          code: "CURRENT_VERSION_UNAVAILABLE",
          message: "无法读取当前 App 版本，本次不检查更新。",
        },
      }),
      installUpdate: vi.fn(),
    });
    await failingController.refresh();
    expect(elements.card.hidden).toBe(true);
    expect(elements.diagnostic.hidden).toBe(false);
    expect(elements.diagnostic.textContent).toContain(
      "CURRENT_VERSION_UNAVAILABLE",
    );
    expect(elements.diagnostic.textContent).not.toContain("secret");
  });

  it("下载期间禁用按钮并显示进度，失败保留提示卡且不暴露异常", async () => {
    const elements = updateElements();
    let rejectInstall!: (error: Error) => void;
    const pendingInstall = new Promise<void>((_resolve, reject) => {
      rejectInstall = reject;
    });
    const installUpdate = vi.fn(
      async (
        _manifest: unknown,
        onProgress: (progress: {
          phase: string;
          percent: number | null;
        }) => void,
      ) => {
        onProgress({ phase: "DOWNLOADING", percent: 42 });
        await pendingInstall;
      },
    );
    const controller = createDialerUpdateController({
      elements,
      check: async () => ({
        status: "update",
        currentVersion: { versionCode: 3, versionName: "1.2" },
        manifest: validateDialerUpdateManifest(VALID_MANIFEST),
        diagnostic: null,
      }),
      installUpdate,
    });
    await controller.refresh();

    const installing = controller.installUpdate();
    expect(elements.button.disabled).toBe(true);
    await vi.waitFor(() => {
      expect(elements.message.textContent).toContain("42%");
    });

    rejectInstall(
      Object.assign(new Error("internal token=secret"), {
        code: "UPDATE_HASH",
      }),
    );
    await expect(installing).resolves.toBe(false);
    expect(elements.card.hidden).toBe(false);
    expect(elements.button.disabled).toBe(false);
    expect(elements.message.textContent).toContain("UPDATE_HASH");
    expect(elements.message.textContent).not.toContain("secret");
    expect(elements.button.textContent).toBe("重新下载并安装");
  });

  it("安装器打开后提示必须由用户手动确认，绝不宣称已安装", async () => {
    const elements = updateElements();
    const installUpdate = vi.fn(async () => ({
      installerOpened: true,
      userConfirmationRequired: true,
    }));
    const controller = createDialerUpdateController({
      elements,
      check: async () => ({
        status: "update",
        currentVersion: { versionCode: 3, versionName: "1.2" },
        manifest: validateDialerUpdateManifest(VALID_MANIFEST),
        diagnostic: null,
      }),
      installUpdate,
    });
    await controller.refresh();

    await expect(controller.installUpdate()).resolves.toBe(true);
    expect(elements.message.textContent).toContain("手动确认");
    expect(elements.message.textContent).not.toMatch(/已安装|安装完成/);
    expect(elements.button.textContent).toBe("重新下载并安装");
  });

  it("未知源权限缺失时提示先到系统设置授权后重试", async () => {
    const elements = updateElements();
    const installUpdate = vi.fn(async () => ({
      installerOpened: false,
      openedSettings: true,
      userConfirmationRequired: true,
    }));
    const controller = createDialerUpdateController({
      elements,
      check: async () => ({
        status: "update",
        currentVersion: { versionCode: 3, versionName: "1.2" },
        manifest: validateDialerUpdateManifest(VALID_MANIFEST),
        diagnostic: null,
      }),
      installUpdate,
    });
    await controller.refresh();

    await expect(controller.installUpdate()).resolves.toBe(true);
    expect(elements.card.hidden).toBe(false);
    expect(elements.button.disabled).toBe(false);
    expect(elements.message.textContent).toContain(
      "允许安装未知应用",
    );
    expect(elements.message.textContent).toContain("重试");
    expect(elements.message.textContent).not.toContain(
      "已打开系统安装器",
    );
  });

  it("busy 时刷新不会覆盖下载按钮和进度状态", async () => {
    const elements = updateElements();
    let rejectInstall!: (error: Error) => void;
    const pendingInstall = new Promise<void>((_resolve, reject) => {
      rejectInstall = reject;
    });
    const check = vi
      .fn()
      .mockResolvedValueOnce({
        status: "update",
        currentVersion: { versionCode: 3, versionName: "1.2" },
        manifest: validateDialerUpdateManifest(VALID_MANIFEST),
        diagnostic: null,
      })
      .mockResolvedValue({
        status: "current",
        currentVersion: { versionCode: 4, versionName: "1.3" },
        manifest: null,
        diagnostic: null,
      });
    const controller = createDialerUpdateController({
      elements,
      check,
      installUpdate: async () => {
        await pendingInstall;
      },
    });
    await controller.refresh();

    const installing = controller.installUpdate();
    expect(elements.button.disabled).toBe(true);
    await controller.refresh();
    expect(elements.card.hidden).toBe(false);
    expect(elements.button.disabled).toBe(true);
    expect(elements.button.textContent).toBe("正在下载并校验…");

    rejectInstall(new Error("stop test"));
    await expect(installing).resolves.toBe(false);
  });

  it("APK 长度错误显示专用安全文案和错误码", async () => {
    const elements = updateElements();
    const controller = createDialerUpdateController({
      elements,
      check: async () => ({
        status: "update",
        currentVersion: { versionCode: 3, versionName: "1.2" },
        manifest: validateDialerUpdateManifest(VALID_MANIFEST),
        diagnostic: null,
      }),
      installUpdate: async () => {
        throw Object.assign(new Error("internal length detail"), {
          code: "UPDATE_APK_LENGTH",
        });
      },
    });
    await controller.refresh();

    await expect(controller.installUpdate()).resolves.toBe(false);
    expect(elements.message.textContent).toContain(
      "UPDATE_APK_LENGTH",
    );
    expect(elements.message.textContent).toContain("更新包大小");
    expect(elements.message.textContent).not.toContain(
      "internal length detail",
    );
  });
});
