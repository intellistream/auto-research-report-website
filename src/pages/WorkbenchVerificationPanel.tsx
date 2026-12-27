import { normalizeVerification, verificationBudget, verificationExplanations, verificationLocations, verificationMessages, verificationSummary, type StageVerification } from "./workbench-skill-runs-api";

export function WorkbenchVerificationPanel({ check }: { check: StageVerification }) {
  check = normalizeVerification(check);
  const budget = verificationBudget(check);
  const explanations = [...new Set([...check.codes, ...check.issues].map(item => item.code))]
    .flatMap(code => verificationExplanations.has(code) ? [verificationExplanations.get(code)!] : []);
  return <details className="wb-verification">
    <summary>{verificationSummary(check)}</summary>
    <p>{check.codes.map(c => (verificationMessages.get(c.code) ?? "待复核") + " × " + c.count).join(" · ")}</p>
    {explanations.map(text => <p key={text} className="wb-verification-explanation">{text}</p>)}
    {budget && <section className="wb-experiment-budget" data-status={budget.status} aria-label="实验预算核验">
      <h5>实验预算核验</h5>
      <p>{budget.status === "within_budget" ? "预算内" : budget.status === "exceeded" ? "超出预算" : "预算未知（待核算）"}
        {" · "}{budget.gpuHours && budget.maxGpuHours ? `预计 ${budget.gpuHours} / ${budget.maxGpuHours} GPU·h` : "预算明细未知"}
        {" · "}{budget.executable ? "可执行" : "暂不可直接执行"}</p>
      {!!budget.reduceRows.length && <p>建议优先缩减{budget.reduceRows.map(row => "第 " + row + " 行").join("、")}</p>}
    </section>}
    <ol>{check.issues.map((issue, index) => <li key={index}>{/^b[1-9]\d*$/.test(issue.blockId) ? "第 " + issue.blockId.slice(1) + " 行" : "全稿"}
      {" · "}{verificationMessages.get(issue.code) ?? "请对照原文"}
      <span className="wb-recheck-locations">{verificationLocations(issue).map((label, i) => <span key={i}>{label}</span>)}</span>
    </li>)}</ol>
  </details>;
}
