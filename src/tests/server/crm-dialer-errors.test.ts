// @vitest-environment node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DialerApiError,
  type DialerApiErrorCode,
} from "@/server/crm/dialer/errors";
import { dialerErrorResponse } from "@/server/crm/dialer/http";

const DEVICE_BINDING_CODES = [
  "DEVICE_BOUND_TO_ANOTHER_USER",
  "DEVICE_ALREADY_BOUND",
  "USER_ALREADY_HAS_DEVICE",
] as const;

describe("外呼公共错误契约", () => {
  it("设备绑定业务码属于公共 DialerApiErrorCode", async () => {
    const source = await readFile(
      path.join(
        process.cwd(),
        "src/server/crm/dialer/errors.ts",
      ),
      "utf8",
    );

    for (const code of DEVICE_BINDING_CODES) {
      expect(source).toContain(`"${code}"`);
    }
  });

  it("设备绑定错误保持 409 且可安全序列化", async () => {
    for (const code of DEVICE_BINDING_CODES) {
      const typedCode: DialerApiErrorCode = code;
      const response = dialerErrorResponse(
        new DialerApiError(typedCode, 409, "设备绑定冲突"),
      );
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: code,
        message: "设备绑定冲突",
      });
    }
  });

  it("配对不同通过向下强制转换扩展错误码", async () => {
    const source = await readFile(
      path.join(
        process.cwd(),
        "src/server/crm/dialer/devices.ts",
      ),
      "utf8",
    );

    expect(source).not.toContain('as DialerApiError["code"]');
  });
});
