import { describe, expect, test } from "vitest";
import { guardFormula, needsFormulaGuard } from "./csvFormula";

/**
 * 判据是两条 CSV 出口共用的安全契约，所以单独锁住每一类前缀——
 * 尤其是 `-repo-demo`：Claude 的项目目录名总是以 `-` 开头，误加引号会把
 * 安全措施变成数据损坏。
 */
describe("needsFormulaGuard", () => {
  test("= + @ 与制表符、回车开头一律防护", () => {
    for (const value of ["=cmd()", "+1", "@SUM(A1)", "\tcmd", "\rcmd"]) {
      expect(needsFormulaGuard(value), value).toBe(true);
    }
  });

  test("- 后接数字或公式符号时防护", () => {
    for (const value of ["-2+3", "-.5", "-(1+2)", "-=1", "-+1", "--1", "-@SUM(A1)"]) {
      expect(needsFormulaGuard(value), value).toBe(true);
    }
  });

  test("-repo-demo、单独的 - 和普通文本不防护", () => {
    for (const value of ["-repo-demo", "-", "- repo", "-Users-tester-project"]) {
      expect(needsFormulaGuard(value), value).toBe(false);
    }
    for (const value of ["正常文本", "2+3", "a=b", " repo", ""]) {
      expect(needsFormulaGuard(value), value).toBe(false);
    }
  });
});

describe("guardFormula", () => {
  test("命中判据时前置单引号，否则原样返回", () => {
    expect(guardFormula("=1+1")).toBe("'=1+1");
    expect(guardFormula("-2+3")).toBe("'-2+3");
    expect(guardFormula("-repo-demo")).toBe("-repo-demo");
    expect(guardFormula("-")).toBe("-");
    expect(guardFormula("正常文本")).toBe("正常文本");
  });
});
