import { describe, expect, it } from "vitest";
import { equipmentLabelTarget } from "@/lib/equipment/label";

describe("设备贴码地址", () => {
  it("只把配置中的可信站点和资产编号写入二维码链接", () => {
    expect(equipmentLabelTarget("https://lmp.example.test/", " ph-001 ")).toEqual({
      href: "https://lmp.example.test/assets/PH-001", localOnly: false,
    });
  });

  it("标记本机试用地址，不将其当作正式贴纸", () => {
    for (const origin of ["http://localhost:3419", "http://127.0.0.1:3419", "http://[::1]:3419"]) {
      expect(equipmentLabelTarget(origin, "PH-001")).toEqual({
        href: `${origin}/assets/PH-001`, localOnly: true,
      });
    }
  });

  it("拒绝空配置、非站点地址、凭据和不合法的编号", () => {
    for (const origin of [
      undefined, "", "//lmp.example.test", "javascript:alert(1)", "https://u:p@lmp.example.test",
      "https://lmp.example.test/login", "https://lmp.example.test?credential=secret", "https://lmp.example.test/#test",
    ]) {
      expect(equipmentLabelTarget(origin, "PH-001")).toBeNull();
    }
    expect(equipmentLabelTarget("https://lmp.example.test", "../../admin")).toBeNull();
  });
});
