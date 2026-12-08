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
import KvResearchQuestions, { KvReadingMatches } from "./KvResearchQuestions";
import { representativePaperCount, researchCategories, researchOrder } from "./kv-research-reading";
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
    status="技术专题 · 问题驱动剖析" summary={researchOrder.length + " 类研究问题 · " + stats.prs + " 条工程 PR"}
    detail={representativePaperCount + " 篇代表论文 · " + stats.problems + " 个剖析案例"} repositorySegments={repositorySegments} />;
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
  const requestedCategory = !problemId && !showMods && section === "analysis"
    ? researchOrder.find(key => key === query.get("category")) : undefined;
  if (requestedCategory) normalizedParams.set("category", requestedCategory);
  const selectedCategory = requestedCategory
    ?? researchOrder.find(key => researchCategories[key].cases.some(id => id === problemId))
    ?? "sharing";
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
    params.delete("category");
    params.set("part", "group-mods");
    if (id === "q1") params.delete("modProblem");
    else params.set("modProblem", id);
    setQuery(params, { replace: true });
  }

  return <TopicDetailLayout title="KV 复用" subtitle={section === "guide"
    ? "从一次回答中的 KV 缓存，到两个请求之间的前缀复用。"
    : "沿四类研究问题，对读代表论文、案例与工程证据。"}
    sections={sections.map(item => ({ label: item.label, to: { pathname: KV_PATH, search: item.search },
      current: item.id === section ? "page" : undefined }))}>
    {section === "guide" ? <KvReuseGuide /> : <AclGraphAnalysis problems={KV_PROBLEMS} exactPrSearch
      renderCaseIndex={openCase => <KvResearchQuestions selected={selectedCategory} openCase={openCase}
        onSelect={category => setQuery({ view: "analysis", category }, { replace: true })} />}
      overviewDetail={<KvRelatedMods selectedProblem={selectedModProblem} onSelectProblem={selectModProblem} />} dailyEntries={entries} eyebrow="KV CACHE REUSE"
      problemLabels={{ count: "个剖析案例", navigation: "剖析案例导航", opportunity: "论文与工程如何验证" }}
      copy={{ scope: "四类研究问题对应下方六个工程案例。可按论文名、方法或 PR 编号查找证据，展开卡片查看实验条件和适用范围。" }}
      renderPaperMatches={keyword => <KvReadingMatches keyword={keyword} />}
      renderProblemFooter={problem => <KvQuestionEvidence problemId={problem.id} />} heading="论文与工程案例"
      repositorySummary={repositorySummary} />}
  </TopicDetailLayout>;
}
