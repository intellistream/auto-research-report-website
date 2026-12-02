import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import AclGraphAnalysis from "./AclGraphAnalysis";
import { resolveAclGraphSearch } from "./AclGraphTopic";
import { getAclGraphAnalysisStats } from "./aclgraph-analysis";
import TopicDetailLayout from "./TopicDetailLayout";
import TopicDirectoryCard from "./TopicDirectoryCard";
import type { Entry } from "./TopicPages";
import { KvQuestionEvidence } from "./KvEvidenceFigures";
import KvRelatedMods from "./KvRelatedMods";
import KvReuseGuide from "./KvReuseGuide";
import { KV_DESCRIPTION, KV_PATH, KV_PROBLEMS } from "./kv-reuse";

const sections = [{ id: "guide", label: "导引", search: "" }, { id: "analysis", label: "专题剖析", search: "view=analysis" }];
const stats = getAclGraphAnalysisStats(KV_PROBLEMS);
const repositories = new Map<string, number>();
for (const { prs } of KV_PROBLEMS) {
  for (const { repository } of prs) repositories.set(repository, (repositories.get(repository) ?? 0) + 1);
}
const repositorySegments = [
  { label: "vLLM", count: repositories.get("vllm-project/vllm") ?? 0, className: "topic-directory-vllm" },
  { label: "vLLM Router", count: repositories.get("vllm-project/router") ?? 0, className: "kv-repo-router" },
  { label: "LMCache", count: repositories.get("LMCache/LMCache") ?? 0, className: "kv-repo-lmcache" },
];
const repositorySummary = repositorySegments.map(({ label, count }) => label + " " + count).join(" · ");

export function KvReuseTopicCard() {
  return <TopicDirectoryCard title="KV 复用" description={KV_DESCRIPTION} path={KV_PATH} sections={sections}
    status="技术专题 · 问题驱动剖析" summary={stats.problems + " 个问题 · " + stats.prs + " 条工程 PR"}
    detail={stats.papers + " 篇论文 · 单实例、多实例与外部缓存"} repositorySegments={repositorySegments} />;
}

export default function KvReuseTopic({ entries }: { entries: readonly Entry[] }) {
  const [query, setQuery] = useSearchParams();
  const { normalizedParams, section, problemId } = resolveAclGraphSearch(query, KV_PROBLEMS);
  const showMods = section === "analysis" && !problemId && query.get("part") === "group-mods";
  const requestedMod = showMods ? query.get("modProblem") : null;
  const selectedModProblem = KV_PROBLEMS.find(problem => problem.id === requestedMod)?.id ?? "q1";
  if (showMods) {
    normalizedParams.set("part", "group-mods");
    if (selectedModProblem !== "q1") normalizedParams.set("modProblem", selectedModProblem);
  }
  const canonicalSearch = normalizedParams.toString();
  const needsNormalize = canonicalSearch !== query.toString();
  useEffect(() => {
    if (needsNormalize) setQuery(canonicalSearch, { replace: true });
  }, [canonicalSearch, needsNormalize, setQuery]);
  useEffect(() => {
    if (showMods) document.getElementById("kv-related-mods")?.scrollIntoView({ block: "start" });
    else if (!problemId) window.scrollTo(0, 0);
  }, [section, problemId, showMods]);

  function selectModProblem(id: string) {
    const params = new URLSearchParams(canonicalSearch);
    params.delete("problem");
    params.delete("card");
    params.set("part", "group-mods");
    if (id === "q1") params.delete("modProblem");
    else params.set("modProblem", id);
    setQuery(params, { replace: true });
  }

  return <TopicDetailLayout title="KV 复用" subtitle="从跨请求精确前缀到文档片段复用"
    sections={sections.map(item => ({ label: item.label, to: { pathname: KV_PATH, search: item.search },
      current: item.id === section ? "page" : undefined }))}>
    {section === "guide" ? <KvReuseGuide /> : <AclGraphAnalysis problems={KV_PROBLEMS} exactPrSearch
      overviewDetail={<KvRelatedMods selectedProblem={selectedModProblem} onSelectProblem={selectModProblem} />} dailyEntries={entries} eyebrow="KV CACHE REUSE" evidenceHeading="论文与工程如何验证"
      renderEvidence={problem => <KvQuestionEvidence problemId={problem.id} />} heading="前一次请求留下的 KV，能让下一次请求早多久收到回答？"
      introduction="先在单实例上确定三个条件：前缀匹配到哪里、各层能从哪里恢复、请求获准运行时数据是否还在。多副本服务还要比较排队、搬运与重算的时间。若相同文档前面换了一段文字，还需检验复用后的答案质量。"
      repositorySummary={repositorySummary} />}
  </TopicDetailLayout>;
}
