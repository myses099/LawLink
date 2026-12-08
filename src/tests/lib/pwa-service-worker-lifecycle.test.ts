import { describe, expect, it } from "vitest";
import {
  PWA_RELOAD_GUARD_MS,
  shouldReloadForServiceWorkerChange,
} from "@/components/pwa/service-worker-lifecycle";

describe("PWA 发版换新保护", () => {
  it("首次安装 service worker 时不额外刷新页面", () => {
    expect(
      shouldReloadForServiceWorkerChange({
        hadController: false,
        lastReloadAt: null,
        now: 10_000,
      }),
    ).toBe(false);
  });

  it("已有旧页面在 worker 接管后刷新一次", () => {
    expect(
      shouldReloadForServiceWorkerChange({
        hadController: true,
        lastReloadAt: null,
        now: 10_000,
      }),
    ).toBe(true);
  });

  it("短时间内重复 controllerchange 不形成刷新循环", () => {
    expect(
      shouldReloadForServiceWorkerChange({
        hadController: true,
        lastReloadAt: 10_000,
        now: 10_000 + PWA_RELOAD_GUARD_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldReloadForServiceWorkerChange({
        hadController: true,
        lastReloadAt: 10_000,
        now: 10_000 + PWA_RELOAD_GUARD_MS,
      }),
    ).toBe(true);
  });
});
