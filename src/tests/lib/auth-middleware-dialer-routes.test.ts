import { describe, expect, it } from "vitest";
import { config } from "@/proxy";

function matchesMiddleware(pathname: string) {
  const matcher = config.matcher[0];
  return new RegExp(`^(?:${matcher})$`).test(pathname);
}

describe("authentication middleware dialer routes", () => {
  it("lets device-token APIs handle their own authentication", () => {
    expect(matchesMiddleware("/api/dialer/device/pair")).toBe(false);
    expect(matchesMiddleware("/api/dialer/device/heartbeat")).toBe(false);
    expect(matchesMiddleware("/api/dialer/device/revoke")).toBe(false);
    expect(matchesMiddleware("/api/dialer/commands/next")).toBe(false);
    expect(
      matchesMiddleware("/api/dialer/commands/command-a/ack"),
    ).toBe(false);
    expect(
      matchesMiddleware("/api/dialer/commands/command-a/progress"),
    ).toBe(false);
    expect(
      matchesMiddleware("/api/dialer/commands/command-a/complete"),
    ).toBe(false);
  });

  it("keeps browser pages protected", () => {
    expect(matchesMiddleware("/crm/call-console")).toBe(true);
    expect(matchesMiddleware("/api/enterprise/import")).toBe(true);
  });
});
