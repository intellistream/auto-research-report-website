import { CircleHelp } from "lucide-react";
import { publicUrl } from "./group-index";
import { comparisonLabels, researchTeamLabels, type ComparisonStatus } from "./research-directory";
import type { ResearchMod } from "./research-atlas";

export function External({href,children}:{href:string;children:React.ReactNode}) {
 const url=publicUrl(href);return url?<a href={url} target="_blank" rel="noopener noreferrer">{children}</a>:<span>{children}</span>;
}
export function PyramidKvMmluEvidence() {
 return <section className="gm-mod-questions">
    <h2>MMLU-Pro · 短输入未触发 PyramidKV 压缩</h2>
    <p>Qwen3.5-35B-A3B BF16、910B2、TP2。12,032 条提示长度为 898–2,910 token，这项配置只对超过 4,096 token 的提示生效。固定 70 题上，关闭与开启压缩分别答对 56 题和 55 题，两组压缩提交均为 0。</p>
    <p>该配对用于核对未触发条件。单题答案变化的原因尚未确定。</p>
    <a className="gm-back" href="https://github.com/vLLM-HUST/llm-workloads-and-benchmarks/blob/a9598f74a4dad857e9cce6a55821bce2ef1347db/reports/pyramidkv-rc2-mmlu-20261201/contract.json">负载版本与运行契约</a>
    {" · "}<a className="gm-back" href="https://github.com/vLLM-HUST/llm-workloads-and-benchmarks/tree/a9598f74a4dad857e9cce6a55821bce2ef1347db/reports/pyramidkv-rc2-mmlu-20261201">公开配对实测</a>
    {" · "}<a className="gm-back" href="https://github.com/intellistream/llm-workload-mod-evidence/blob/0542b5783dc53e765e655606d65ce9302795b707/docs/evidence/pyramidkv-mmlu-pro-rc2.md">研究记录（需仓库权限）</a>
   </section>;
}
export function Badge({children,tone=""}:{children:React.ReactNode;tone?:string}){return <span className={"gm-badge "+tone}>{children}</span>;}
export function Empty({children}:{children:React.ReactNode}){return <div className="gm-empty"><CircleHelp size={23} aria-hidden/><p>{children}</p></div>;}

export function ComparisonStatusBadge({ comparison }: { comparison?: { kind: ComparisonStatus } }) {
  if (!comparison) return <Badge tone="warn">待核查</Badge>;
  return <Badge tone={comparison.kind === "context" || comparison.kind === "no" ? "warn" : ""}>{comparisonLabels[comparison.kind]}</Badge>;
}

export function ResearchByline({ mod }: { mod: Pick<ResearchMod, "team" | "people"> }) {
  return <div className="gm-card-meta gm-atlas-byline">
    <span className={"gm-atlas-team " + mod.team}>{researchTeamLabels[mod.team]}</span>
    {mod.people.split(" · ").map(part => {
      const match = /^(导师|维护|负责人|协作)\s+(.+)$/.exec(part);
      return match ? <span key={part}>{match[1]} <strong className={match[1] === "导师" ? "gm-atlas-advisor" : "gm-atlas-member"}>{match[2]}</strong></span>
        : <span key={part}>{part}</span>;
    })}
  </div>;
}
