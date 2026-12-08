/**
 * 表格公式注入（CWE-1236）的**唯一判据**：两条 CSV 出口共用这里，避免正则
 * 各改各的漂移。
 *
 * Excel / Numbers / Sheets 打开 CSV 时，以 `=`、`+`、`@`、`-` 或控制字符
 * （制表符、回车）开头的单元格会被当成公式求值。导出的文件天然会被转发，
 * 所以字段内容必须在不该求值的地方被降级为纯文本。OWASP 的做法是前置一个
 * 单引号（表格软件读作「纯文本」且不显示）。
 *
 * 但直接照搬 `^[=+\-@\t\r]` 会误伤本项目最常见的值：Claude Code 把项目绝对
 * 路径编码成目录名时把 `/` 换成 `-`，`projectLabel` 因此**总是以 `-` 开头**
 * （`/repo/demo` → `-repo-demo`）。逐个加 `'` 会让脚本消费到 `'-repo-demo`，
 * 多出的字符比公式本身更难排查——这是把安全措施做成了数据损坏。
 *
 * 所以 `-` 单独判断：只有后面紧跟**公式式字符**时才防护——数字、`.`、`(`，
 * 以及 `=`、`+`、`-`、`@`。`-2+3`、`-.5`、`-=1`、`--1` 是公式；
 * `-repo-demo`、单独一个 `-` 不是。数字列本身不走这里（见各 CSV 实现），
 * 所以 `-3.5` 这样的负数读数不会被误改成文本。
 */
const FORMULA_START = /^[=+@\t\r]|^-(?=[0-9.(=+\-@])/u;

/** 该字段是否会被表格软件当成公式求值。 */
export function needsFormulaGuard(value: string): boolean {
  return FORMULA_START.test(value);
}

/** 需要时前置 `'`；其余原样返回。只处理字符串字段。 */
export function guardFormula(value: string): string {
  return needsFormulaGuard(value) ? `'${value}` : value;
}
