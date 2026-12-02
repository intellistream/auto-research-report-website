import { useSearchParams } from "react-router-dom";
import AclGraphAnalysis from "./AclGraphAnalysis";
import TopicDetailLayout from "./TopicDetailLayout";
import TopicDirectoryCard from "./TopicDirectoryCard";
import { SWARMEVOLVE_PROBLEMS } from "./swarmevolve-analysis";

export const swarmevolveTopicId = "swarmevolve";
const path = `/topics/${swarmevolveTopicId}`;
const title = "SwarmEvolve";
const subtitle = "在 vLLM-HUST 上的实现与评估";
const sections = [
  { label: "导引", search: "" },
  { label: "专题剖析", search: "view=analysis" },
];

export function SwarmEvolveTopicCard() {
  return <TopicDirectoryCard title={title} path={path} sections={sections}
    description="了解潜空间分支探索、Qwen3.5 的状态接续，以及 r10/Ascend 上的实测结果。" />;
}

export default function SwarmEvolveTopic() {
  const [query] = useSearchParams();
  const analysis = query.get("view") === "analysis" || query.has("problem") || query.has("card");

  return <TopicDetailLayout title={title} subtitle={subtitle} sections={sections.map((section, index) => ({
    label: section.label,
    to: { pathname: path, search: section.search },
    current: (analysis ? index === 1 : index === 0) ? "page" : undefined,
  }))}>
    {analysis ? <AclGraphAnalysis problems={SWARMEVOLVE_PROBLEMS} overviewTitle="MOD 接入、状态接续与效果评估" /> : (
      <article className="acl-analysis">
        <header className="acl-analysis-overview">
          <h2>让多个推理分支共同探索一个问题</h2>
          <p>SwarmEvolve 让多个 agent 在模型内部推进推理，按隐藏状态差异筛选分支，再将所选分支的信息交给汇总模型。原论文在程序搜索中生成并评分候选程序，评分再反馈给下一轮。</p>
        </header>
        <section className="acl-problem-section" aria-labelledby="swarmevolve-flow">
          <h2 id="swarmevolve-flow">论文中的搜索流程</h2>
          <ol>
            <li>把任务和已有反馈交给多个 agent。</li>
            <li>推进潜空间分支，按隐藏状态差异筛选。</li>
            <li>汇总所选分支的缓存，生成候选程序。</li>
            <li>执行并评分，把结果反馈给下一轮。</li>
          </ol>
          <p>在 vLLM-HUST 的实现中，Qwen3.5 还需要处理 Gated DeltaNet 的递推状态。专题剖析介绍固定 r10 环境的接入与回退，以及已有的质量和耗时对照。</p>
          <p><a href="https://arxiv.org/html/2611.08483v1#S3">原论文 §3</a></p>
        </section>
      </article>
    )}
  </TopicDetailLayout>;
}
