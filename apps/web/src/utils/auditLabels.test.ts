import { describe, expect, it } from "vitest";
import { auditActionLabel, auditTargetTypeLabel } from "./auditLabels";

describe("auditLabels", () => {
  it("映射登录、退出与批次动作，未知动作原样回退", () => {
    expect(auditActionLabel("auth.login")).toBe("登录");
    expect(auditActionLabel("auth.logout")).toBe("退出登录");
    expect(auditActionLabel("batch.created")).toBe("创建批次");
    expect(auditActionLabel("custom.action")).toBe("custom.action");
  });

  it("映射常见目标类型为中文标签，未知类型原样回退", () => {
    expect(auditTargetTypeLabel("user")).toBe("用户");
    expect(auditTargetTypeLabel("project")).toBe("项目");
    expect(auditTargetTypeLabel("project_member")).toBe("项目成员");
    expect(auditTargetTypeLabel("storage_location")).toBe("存储位置");
    expect(auditTargetTypeLabel("ml_backend")).toBe("模型服务");
    expect(auditTargetTypeLabel("unknown_entity")).toBe("unknown_entity");
  });
});
