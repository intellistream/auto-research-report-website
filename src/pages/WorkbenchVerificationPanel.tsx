import { verificationMessages, verificationSummary, type StageVerification } from "./workbench-skill-runs-api";

export function WorkbenchVerificationPanel({ check }: { check: StageVerification }) {
  return <details className="wb-verification">
    <summary>{verificationSummary(check)}</summary>
    <p>{check.codes.map(c => (verificationMessages.get(c.code) ?? "待复核") + " × " + c.count).join(" · ")}</p>
    <ol>{check.issues.map((issue, index) => <li key={index}>{issue.blockId === "b0" ? "全稿" : "第 " + issue.blockId.slice(1) + " 行"}
      {" · "}{verificationMessages.get(issue.code) ?? "请对照原文"}</li>)}</ol>
  </details>;
}
