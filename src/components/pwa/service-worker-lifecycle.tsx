"use client";

import { useEffect } from "react";

export const PWA_UPDATE_INTERVAL_MS = 5 * 60_000;
export const PWA_RELOAD_GUARD_MS = 30_000;
const PWA_RELOAD_GUARD_KEY = "lawlink:pwa-update-reload-at";

export function shouldReloadForServiceWorkerChange(input: {
  hadController: boolean;
  lastReloadAt: number | null;
  now: number;
}) {
  if (!input.hadController) return false;
  if (input.lastReloadAt === null) return true;
  return (
    !Number.isFinite(input.lastReloadAt) ||
    input.now - input.lastReloadAt >= PWA_RELOAD_GUARD_MS
  );
}

function readReloadGuard() {
  try {
    const value = Number(window.sessionStorage.getItem(PWA_RELOAD_GUARD_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeReloadGuard(now: number) {
  try {
    window.sessionStorage.setItem(PWA_RELOAD_GUARD_KEY, String(now));
  } catch {
    // Storage can be unavailable in hardened browser modes. The in-memory
    // guard still prevents duplicate reloads for this page lifecycle.
  }
}

/**
 * Refreshes a controlled PWA tab when a new deployment takes over its service
 * worker. This avoids long-lived tabs calling stale Next.js Server Actions.
 */
export function ServiceWorkerLifecycle() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    const hadController = Boolean(navigator.serviceWorker.controller);
    let disposed = false;
    let refreshing = false;
    let lastReloadAt = readReloadGuard();

    const updateRegistration = () => {
      if (disposed) return;
      void navigator.serviceWorker
        .getRegistration()
        .then((registration) => registration?.update())
        .catch(() => {
          // Offline or transient browser failures should not affect the page.
        });
    };

    const onControllerChange = () => {
      if (disposed || refreshing) return;
      const now = Date.now();
      if (
        !shouldReloadForServiceWorkerChange({
          hadController,
          lastReloadAt,
          now,
        })
      ) {
        return;
      }
      refreshing = true;
      lastReloadAt = now;
      writeReloadGuard(now);
      window.location.reload();
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") updateRegistration();
    };

    navigator.serviceWorker.addEventListener(
      "controllerchange",
      onControllerChange,
    );
    window.addEventListener("focus", updateRegistration);
    window.addEventListener("online", updateRegistration);
    document.addEventListener("visibilitychange", onVisible);

    const initialUpdate = window.setTimeout(updateRegistration, 2_000);
    const interval = window.setInterval(
      updateRegistration,
      PWA_UPDATE_INTERVAL_MS,
    );

    return () => {
      disposed = true;
      navigator.serviceWorker.removeEventListener(
        "controllerchange",
        onControllerChange,
      );
      window.removeEventListener("focus", updateRegistration);
      window.removeEventListener("online", updateRegistration);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(initialUpdate);
      window.clearInterval(interval);
    };
  }, []);

  return null;
}
