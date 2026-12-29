import { matchCommandPR } from "../features/reader/search";
import { lookupPapers, paperReadDepthLabel, type PaperLookupRecord } from "../features/reader/paper-lookup";
import type { SearchCategory } from "../features/reader/command-terms";
import type { CommandCatalog } from "../features/reader/command-builder";
import { navigationTerm, normalizeTerms, sources } from "../navigation-terms";
import stageNames from "../inference-stages.json";
import type { TopicIndex } from "../pages/TopicPages";
import type { uniquePRs } from "../pages/ReportTrends";
import type { Catalog } from "../pages/report-preview-data";
import { topicsInDisplayOrder } from "../pages/topic-order";
import { matchingReadings, researchCategories, researchOrder } from "../pages/kv-research-reading";

const pipelineTopicSearchEntry = {
  id: "pipeline-reordering", title: "流水线优化",
  description: "导引与专题剖析：主机与设备衔接、微批拆分、计算通信跨设备执行、主机与设备协同、设备内算子间流水；执行重叠与流水空泡。",
};
const aclGraphDescription = "导引 · 专题剖析：理解图捕获与重放，按核心问题拆解 Research Gap、论文方法与社区 PR。";
const topicKeywords: Record<string, string> = {
  "pipeline-reordering": "pipeline optimization reordering 流水线重排 overlap async scheduling DBO microbatch NanoFlow Opara FlashOverlap CloudMatrix384 StreamEP StreamInfer 跨设备执行 主机与设备协同 设备内算子间 TTFT TPOT 流水空泡 64145 66052 63483 19716 19909 66465",
  "distributed-inference-control-plane": "distributed inference control plane RIDE ThunderAgent MORI Dynamo Llumnix Ray 分布式推理控制面 放行 恢复 路由 排空",
  "speculative-decoding": "speculative decoding 投机解码 推测解码 草稿 验证 EAGLE MTP DFlash",
  "distributed-parallel-optimization": "distributed parallel optimization data parallelism tensor parallelism pipeline parallelism expert parallelism context parallelism sequence parallelism DP TP PP EP CP PCP DCP AllReduce AllGather ReduceScatter AllToAll 数据并行 专家并行 专家热点 分布式并行计算优化 跨卡 跨节点 拓扑 通信",
  "kv-quantization": "KV 量化 KV 缓存量化 KV cache quantization",
  "kv-eviction": "KV驱逐 KV 驱逐 KV eviction prefix cache preemption retraction 前缀驱逐 抢占 回撤",
  "kv-reuse": "KV cache prefix caching APC KV 复用 KV 缓存复用 KV复用 前缀复用 片段复用",
  "operator-optimization": "kernel optimization 算子融合 访存 OPset Persistent MatMul GEMM SwiGLU Triton Ascend 矩阵乘 冗余清零 Hydragen FlashAttention Flash Attention 共享前缀 级联注意力 HBM",
  rsi: "recursive self-improvement self-evolving inference systems 推理引擎 递归自优化 热更新 算子优化 kernel optimization",
  "pd-disaggregation": "PD分离 PD 分离 P/D 分离 PD混部 Prefill Decode Disaggregation 解耦 多轮增量 轮中交接 跨D接力 Memory Plane AMPD PPD FluidPD Libra Cronus DepthPivot FlowPrefill TaiChi STAR",
  "sparse-kv": "sparse KV DeepSeek-V4-Flash CSA DSA ECHO HiSparse LeanSparse Agent 工具窗口 Top-k",
};

const stageCatalog = [
  { key: "startup", label: stageNames.startup, en: "Startup & Model Loading", desc: "权重加载、量化初始化、图捕获预热" },
  { key: "scheduling", label: stageNames.scheduling, en: "Request Scheduling", desc: "连续批处理、请求排队、多模态预算" },
  { key: "prefill", label: stageNames.prefill, en: "Prefill", desc: "并行编码提示词、建立 KV 缓存与首 token" },
  { key: "pd_transfer", label: stageNames.pd_transfer, en: "KV Disaggregation", desc: "分离部署下跨节点 KV 缓存推拉传输" },
  { key: "decode", label: stageNames.decode, en: "Autoregressive Decode", desc: "复用 KV 缓存逐词元生成、融合 MoE/注意力" },
  { key: "speculative", label: stageNames.speculative, en: "Speculative Decoding", desc: "草稿模型采样与目标模型并行验证" },
  { key: "output_return", label: stageNames.output_return, en: "Streaming Output", desc: "增量解码、工具调用解析与流式返回" },
  { key: "resource_reclaim", label: stageNames.resource_reclaim, en: "Reclaim & Prefix Reuse", desc: "释放请求占用、保留前缀缓存供后续复用" },
] as const;

const stageLabels: Record<string, string> = stageNames;

export type SearchResultItem = {
  id: string;
  kind: "topic" | "stage" | "report" | "pr" | "mod" | "paper";
  title: string;
  subtitle: string;
  badge?: string;
  badgeTone?: "vllm" | "ascend" | "topic" | "stage" | "report";
  to: string;
  evidence?: PaperLookupRecord;
};

export function computeCommandSearchResults({ query, category, topics, days, catalog, deduplicatedPRs, matched = false, commands, hits, dailyPapers = [] }: {
  query: string;
  category: SearchCategory;
  topics?: ReadonlyArray<Pick<TopicIndex["topics"][number], "id" | "title" | "description">>;
  days: string[];
  catalog?: Catalog;
  deduplicatedPRs: ReturnType<typeof uniquePRs>;
  matched?: boolean;
  commands: CommandCatalog;
  hits: ReadonlySet<string>;
  dailyPapers?: readonly PaperLookupRecord[];
}): SearchResultItem[] {
  const needle = query.normalize("NFKC").trim().toLowerCase().replace(/^#\s*/, "");
  const normalizedNeedle = normalizeTerms(needle);
  const matchesTerm = (value: string) => !needle || value.toLowerCase().includes(needle) || normalizeTerms(value).includes(normalizedNeedle);
  const list: SearchResultItem[] = [];

  if (category === "all" || category === "topic") {
    for (const record of lookupPapers([...commands.papers, ...dailyPapers], query)) {
      const { arxivId, version } = record.paperIdentity;
      const identityLabel = arxivId ? `${arxivId}${version === null ? " · 版本未提供" : `v${version}`}` : "版本未提供";
      list.push({ id: "paper-" + record.key, kind: "paper", title: record.title,
        subtitle: `${identityLabel} · ${paperReadDepthLabel[record.readDepth]} · ${record.sourceLabel}`,
        badge: "论文", badgeTone: "topic", to: record.to, evidence: record });
    }
  }

  // 1. Topics & Stages
  if (category === "all" || category === "topic") {
    const searchTopics = topics ?? [
      {
        id: "aclgraph",
        title: "ACL Graph",
        description: aclGraphDescription,
      },
      {
        id: "speculative-decoding",
        title: "推测解码",
        description: "跟踪草稿模型、候选词元生成与验证，以及推测解码运行时适配",
      },
      {
        id: "distributed-inference-control-plane",
        title: "分布式推理控制面",
        description: "分布式请求调度、分布式 KV 优化、分布式多实例优化。",
      },
      {
        id: "distributed-parallel-optimization",
        title: "分布式并行计算优化",
        description: "大模型推理多设备协同：并行配置、集合通信、流水线与专家负载、长上下文分片。",
      },
      { id: "rsi", title: "推理引擎自进化（RSI）", description: "算子搜索、引擎演化、在线更新与独立验收。" },
      { id: "kv-reuse", title: "KV 复用", description: commands.kvDescription },
      { id: "operator-optimization", title: "算子优化", description: "OPset 的矩阵清零与门控融合、Hydragen 的共享前缀和 FlashAttention 的分块计算。" },
    ];
    const topicsWithPipeline = searchTopics.some(t => t.id === pipelineTopicSearchEntry.id)
      ? searchTopics : [...searchTopics, pipelineTopicSearchEntry];
    for (const topic of topicsInDisplayOrder(topicsWithPipeline)) {
      const t = { ...topic, title: navigationTerm(topic.title) };
      if (t.id === "rsi" && needle) {
        for (const card of commands.rsi) {
          if (hits.has("rsi:" + card.id)) list.push({
            id: "topic-rsi-card-" + card.id, kind: "topic", title: card.title, subtitle: card.subtitle,
            badge: "论文详情", badgeTone: "topic", to: card.to,
          });
        }
      }
      if (t.id === "distributed-parallel-optimization") {
        const problems = commands.parallel;
        const topicMatch = !needle || `${t.title} ${t.description} ${topicKeywords[t.id]}`.toLowerCase().includes(needle);
        const matchedProblems = problems.filter(problem => topicMatch || hits.has("parallel:" + problem.id) || problem.cards.some(card => hits.has(card.key)));
        if (matchedProblems.length || topicMatch) {
          for (const [view, label] of [["guide", "导引"], ["analysis", "专题剖析"]] as const) {
            list.push({ id: `topic-${t.id}-${view}`, kind: "topic", title: `${t.title} · ${label}`,
              subtitle: t.description, badge: label, badgeTone: "topic",
              to: commands.parallelPath + (view === "analysis" ? "?view=analysis" : "") });
          }
        }
        for (const problem of matchedProblems) {
          const params = new URLSearchParams({ view: "analysis", problem: problem.id });
          list.push({ id: `topic-${t.id}-problem-${problem.id}`, kind: "topic", title: `${t.title} · ${problem.shortTitle}`,
            subtitle: problem.title, badge: "核心问题", badgeTone: "topic", to: `${commands.parallelPath}?${params}` });
          // Card bodies, limitations and evidence locations are searchable, with one stable detail target per card.
          for (const card of problem.cards) {
            if (!needle || !hits.has(card.key)) continue;
            list.push({ id: `topic-${t.id}-card-${card.id}`, kind: "topic",
              title: card.title,
              subtitle: card.summaryLine, badge: card.kind === "paper" ? "论文详情" : "PR 详情", badgeTone: "topic",
              to: card.to });
          }
        }
        continue;
      }
      if (t.id === "aclgraph") {
        const stats = commands.stats;
        const hay = "acl graph aclgraph acl graph 昇腾 图执行 捕获 重放 回放 动态状态 专题 " + aclGraphDescription;
        if (matchesTerm(hay) || commands.acl.some(problem => hits.has("acl:" + problem.id))) {
          list.push({
            id: "topic-aclgraph-guide",
            kind: "topic",
            title: "ACL Graph · 导引",
            subtitle: "理解昇腾图执行的捕获、重放与动态状态",
            badge: "导引",
            badgeTone: "topic",
            to: "/topics/aclgraph",
          }, {
            id: "topic-aclgraph-analysis",
            kind: "topic",
            title: "ACL Graph · 专题剖析",
            subtitle: stats.problems > 0
              ? `${stats.problems} 大核心问题 · ${stats.papers} 篇论文 · ${stats.prs} 条 PR · Research Gap 与证据剖析`
              : aclGraphDescription,
            badge: "专题剖析",
            badgeTone: "topic",
            to: "/topics/aclgraph?view=analysis",
          });
        }
        for (const problem of commands.acl) {
          if (!needle || hits.has("acl:" + problem.id) || "aclgraph acl graph 图执行 专题剖析".includes(needle)) {
            const params = new URLSearchParams({ view: "analysis", problem: problem.id });
            list.push({
              id: `topic-aclgraph-problem-${problem.id}`,
              kind: "topic",
              title: `ACL Graph · 问题 ${String(problem.index).padStart(2, "0")} · ${problem.shortTitle}`,
              subtitle: problem.title,
              badge: "核心问题",
              badgeTone: "topic",
              to: `/topics/aclgraph?${params.toString()}`,
            });
          }
        }
        continue;
      }
      if (t.id === "kv-reuse" && needle) {
        const matchTopic = matchesTerm(`${t.title} ${t.description} ${topicKeywords[t.id]}`);
        for (const [view, label] of [["guide", "导引"], ["analysis", "专题剖析"]] as const) {
          if (!matchTopic && !("kv复用" + label).includes(needle.replace(/\s+/g, ""))) continue;
          list.push({ id: "topic-kv-" + view, kind: "topic", title: t.title + " · " + label,
            subtitle: view === "guide" ? t.description : "四类研究问题、六个案例与论文和工程证据",
            badge: label, badgeTone: "topic", to: commands.kvPath + (view === "analysis" ? "?view=analysis" : "") });
        }
        for (const key of researchOrder) {
          const chapter = researchCategories[key];
          if (chapter.category.includes(needle)) {
            list.push({ id: "topic-kv-category-" + key, kind: "topic", title: t.title + " · " + chapter.category,
              subtitle: chapter.question, badge: "研究问题", badgeTone: "topic",
              to: commands.kvPath + "?view=analysis&category=" + key });
          }
        }
        for (const { paper: [name, venue, year, focus] } of matchingReadings(needle)) {
          list.push({ id: "kv-reading-" + name, kind: "topic", title: name + " · " + venue + " " + year,
            subtitle: focus, badge: "代表论文", badgeTone: "topic", to: commands.readings[name] });
        }
        for (const problem of commands.kv) {
          if (hits.has("kv:" + problem.id)) list.push({
            id: "topic-kv-" + problem.id, kind: "topic", title: t.title + " · " + problem.title,
            subtitle: problem.subtitle, badge: "核心问题", badgeTone: "topic", to: problem.to,
          });
        }
        continue;
      }
      const hay = `${t.title} ${t.description} ${topicKeywords[t.id] ?? ""}`.toLowerCase();
      if (matchesTerm(hay)) {
        list.push({
          id: `topic-${t.id}`,
          kind: "topic",
          title: t.title,
          subtitle: t.description,
          badge: "技术专题",
          badgeTone: "topic",
          to: `/topics/${t.id}`,
        });
      }
    }

    for (const stage of stageCatalog) {
      const hay = `${stage.label} ${stage.en} ${stage.desc} ${stage.key}`.toLowerCase();
      if (matchesTerm(hay)) {
        list.push({
          id: `stage-${stage.key}`,
          kind: "stage",
          title: stage.label,
          subtitle: `${stage.en} · ${stage.desc}`,
          badge: "推理环节",
          badgeTone: "stage",
          to: `/?stage=${stage.key}`,
        });
      }
    }
  }

  if (category === "all" || category === "mod") {
    for (const m of commands.mods.filter(m => !query.trim() || hits.has("mod:" + m.componentId)).slice(0, category === "mod" ? 40 : 5)) {
      list.push({id:"mod-"+m.componentId,kind:"mod",title:m.displayName,subtitle:m.problemSummary,badge:m.eligibilityLabel,badgeTone:"topic",to:m.href ?? "/group-mods/"+m.componentId});
    }
  }

  // 2. Daily Reports
  if (category === "all" || category === "report") {
    const matchedDays = days.filter((d) => !needle || d.includes(needle) || "日报 研报".includes(needle));
    for (const day of matchedDays.slice(0, category === "report" ? 25 : needle ? 6 : 4)) {
      const rec = catalog?.days[day];
      const ver = rec?.versions.find((v) => v.sha256 === rec.current);
      const counts = ver?.counts;
      list.push({
        id: `report-${day}`,
        kind: "report",
        title: `${day} 推理性能日报`,
        subtitle: counts
          ? `vLLM ${counts.upstream} 项 · vLLM Ascend ${counts.ascend} 项${counts.papers ? ` · 论文 ${counts.papers} 篇` : ""}`
          : "阅读当日完整社区工程日报",
        badge: "日报",
        badgeTone: "report",
        to: `/reports/${day}`,
      });
    }
  }

  // 3. Engineering PRs
  if (category === "all" || category === "pr") {
    // The all/topic views already include the matching topic cards above.
    if (category === "pr") for (const problem of commands.parallel) {
      for (const card of problem.cards) {
        if (card.kind !== "pr" || (needle && !hits.has(card.key) && !card.badge.endsWith("#" + needle))) continue;
        list.push({ id: "topic-pr-" + card.prId, kind: "pr", title: card.displayTitle,
          subtitle: card.summaryLine, badge: card.badge, badgeTone: card.tone, to: card.to });
      }
    }
    const matchedPRs = matched ? deduplicatedPRs : deduplicatedPRs.filter(item => matchCommandPR(item, needle));

    for (const pr of matchedPRs.slice(0, category === "pr" ? 40 : needle ? 18 : 6)) {
      const isAscend = pr.workId.includes("vllm-ascend");
      const prNum = pr.workId.split("#").at(-1);
      const search = new URLSearchParams({ section: pr.number, version: pr.version });
      list.push({
        id: `pr-${pr.workId}`,
        kind: "pr",
        title: pr.title,
        subtitle: `${pr.day} · ${stageLabels[pr.stage] ?? "待分类"} · 条目 ${pr.number}`,
        badge: `${isAscend ? sources.ascend.name : "vLLM"} #${prNum}`,
        badgeTone: isAscend ? "ascend" : "vllm",
        to: `/reports/${pr.day}?${search.toString()}`,
      });
    }
  }

  if (!normalizedNeedle) return list;
  function score(item: SearchResultItem) {
    const title = normalizeTerms(item.title);
    if (item.kind === "pr" && item.badge?.endsWith("#" + needle)) return 5;
    if (title === normalizedNeedle) return 4;
    if (title.split(" · ")[0] === normalizedNeedle) return 3;
    return title.includes(normalizedNeedle) ? 2 : 1;
  }
  // Promote a single relevant chapter per topic without losing deep links.
  const sorted = list.sort((a, b) => score(b) - score(a));
  if (category !== "all") return sorted;
  const seen = new Set<string>();
  const extra: SearchResultItem[] = [];
  const first = sorted.filter(item => {
    if (item.kind !== "topic") return true;
    const path = item.to.split(/[?#]/)[0];
    if (seen.has(path)) { extra.push(item); return false; }
    seen.add(path);
    return true;
  });
  return first.concat(extra);
}
