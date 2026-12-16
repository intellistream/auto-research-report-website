import type { ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { safeAnalysisUrl, type AclGraphProblem } from "./aclgraph-analysis";
import { analysisLink } from "./kv-quantization-data";
import TopicCardLink from "./TopicCardLink";
import KvShareLink from "./KvShareLink";

// The card owns the source URL, section, measurements and full interpretation.
// Pin the particular reference used for each short observation within that card.
type Review = {
  question: string;
  rows: { card: string; ref: string; name: string; sourceLabel?: string; finding: string }[];
  check: string;
};

export const reviews: Record<string, Review> = {
  "quantization-granularity": {
    question: "同样用低位宽，哪些选择会改变误差？",
    rows: [
      { card: "paper-kivi", ref: "KIVI-method", name: "KIVI", finding: "K 的同一通道跨位置共享刻度，V 则在同一位置内跨通道共享刻度。异常值影响的范围随之改变。" },
      { card: "paper-kvquant", ref: "KVQuant-bits", name: "KVQuant", sourceLabel: "表 1 · 3 位对照", finding: "在 LLaMA-7B 上，三种 3 位方案占用的估算容量相同，WikiText-2 困惑度却从 10.87 到 5.87 不等。" },
      { card: "pr-vllm-30141", ref: "vLLM-30141", name: "vLLM #30141", sourceLabel: "PR 说明与测试", finding: "FP8 的刻度可以按注意力头预先校准，写缓存和计算注意力时都要使用相应系数。" },
      { card: "pr-vllm-38378", ref: "vLLM-38378-write", name: "vLLM #38378", sourceLabel: "Triton 写入代码", finding: "写入时为每个位置的每个 KV 头分别计算 K、V 的刻度，两个系数合计占 8 字节。" },
    ],
    check: "想知道分组方向本身的作用，可以先固定码本、异常值处理和校准样本，只换量化轴。若同时换了编码方式，就无法把差异单独归给分组。",
  },
  "model-quality": {
    question: "读回误差减小，整篇文档就能答得更准吗？",
    rows: [
      { card: "pr-vllm-70427", ref: "vLLM-70427-rows", name: "vLLM #70427", sourceLabel: "行误差与答题对照", finding: "修正截断后，Llama-3.2-1B 有两行 V 的读回误差明显降低，但 GSM8K 得分仍低于 BF16。" },
      { card: "paper-kvtuner", ref: "KVTuner-longbench", name: "KVTuner", finding: "在 Qwen2.5-7B-Instruct 的 LongBench 测试中，同为平均 4 位，逐层分配的平均分高于统一分配。" },
    ],
    check: "两项工作用的模型和任务不同。要验证局部修复能否改善答题，需对同一模型逐题配对，单列修复后答错的题和被截断的回答。",
  },
  "paged-layout": {
    question: "一页缓存从分配到回收，哪些地方容易漏算？",
    rows: [
      { card: "pr-ascend-11228", ref: "Ascend-11228", name: "Ascend #11228", sourceLabel: "缓存容量表", finding: "A3 稀疏 C8 合并布局后，表中容量变大。原表未标单位，无法直接换算成显存字节数。" },
      { card: "paper-kitty", ref: "Kitty-layout", name: "Kitty", finding: "读取一页 Key 时，所有通道都有低两位，升到 4 位的通道还要读取额外的高两位。" },
      { card: "pr-vllm-48411", ref: "vLLM-48411-width", name: "vLLM #48411", sourceLabel: "页长计算代码", finding: "卸载时要把按位置、按头保存的两套 FP32 系数一起搬走。为对齐留出的空间另计。" },
      { card: "pr-ascend-18485", ref: "Ascend-18485", name: "Ascend #18485", sourceLabel: "页重分配与清零", finding: "MXFP8 页交给新请求时，要让静态 V 系数仍然有效，不能把它和旧数据一起清掉。" },
      { card: "pr-ascend-24792", ref: "Ascend-24792-steps", name: "Ascend #24792", sourceLabel: "批量回填实现", finding: "回收缓存时批量恢复 V 系数，省去主机逐块发起写入的开销。" },
    ],
    check: "这些工作覆盖不同格式。验证某一种布局时，让新请求复用旧页，对照全新页的读回结果。先确认值和系数一致，再比较实际传输字节与回填耗时。",
  },
  "attention-consumption": {
    question: "两种融合分别省去了哪一步？",
    rows: [
      { card: "paper-bitdecoding", ref: "BitDecoding-mechanism", name: "BitDecoding", sourceLabel: "§III–V · 计算路径", finding: "读取历史 K/V 时，把分块反量化和矩阵乘放进同一内核。Blackwell 上另有原生低精度乘法路径。" },
      { card: "pr-vllm-24914", ref: "vLLM-24914", name: "vLLM #24914", sourceLabel: "改动说明与实测", finding: "每次生成都要准备当前的 Q。保持 FP8 缓存不变，把 Q 的量化改写成编译器能融合的操作。" },
    ],
    check: "固定输出长度，逐档增加历史长度，分别计时 Q 的准备和历史 K/V 的读取。若只优化了 Q，就不能用总时延变化估计 K/V 反量化的成本。",
  },
  "serving-benefit": {
    question: "吞吐变高时，还有哪些条件跟着变了？",
    rows: [
      { card: "paper-rethinking", ref: "Rethinking-length", name: "Rethinking KV", finding: "部分请求在压缩缓存后生成了更长的回答，用户可能等得更久。" },
      { card: "pr-hust-693", ref: "HUST-693-mmlu", name: "HUST #693", sourceLabel: "MMLU-Pro 配对记录", finding: "双卡 910B2 的两种配置各完成 200 个请求。动态 INT8 每秒生成的 token 更多，每秒完成的请求却略少。" },
      { card: "pr-vllm-33695", ref: "vLLM-33695", name: "vLLM #33695", sourceLabel: "生成间隔对照表", finding: "单卡 H100 的 gpt-oss-20b 长输入测试中，短滑窗层保留 BF16 比全层使用 FP8 的生成间隔更短。" },
      { card: "pr-ascend-25441", ref: "A3-load", name: "Ascend #25441", sourceLabel: "A3 的两组 128K 数据", finding: "A3 的两组 128K 实验中，一组只统计稳定生成阶段，另一组包含输入处理并共享了前缀。两组的在途请求数也不同。" },
    ],
    check: "若目标是让用户更快收到完整回答，先在相同到达率下检查首字和整条请求的耗时。还要核对输出长度和排队时间，才能解释总耗时的变化。",
  },
  "budget-tradeoff": {
    question: "同样说预算固定，究竟固定了什么？",
    rows: [
      { card: "paper-more-tokens", ref: "MoreTokens-table", name: "More Tokens", sourceLabel: "§7.1 · 表 2", finding: "固定位置数与位宽的乘积后，检索和代码补全得分最高的档位不同。" },
      { card: "paper-hqekv", ref: "HqeKV-method", name: "HqeKV", sourceLabel: "§3.2–3.5 · 式 3", finding: "给定目标平均位宽，联合选择不同位宽的块各占多少、丢弃多少。各块可以使用不同精度。" },
      { card: "paper-kv-pareto", ref: "KVPareto-memory", name: "KV Pareto", sourceLabel: "附录 I · 式 6–8", finding: "估算总内存时，除 KV 缓存外，还计入模型参数与激活峰值。" },
    ],
    check: "用同一分配器记录峰值占用，再比较质量。若某一档因额外索引或整页分配超出上限，就不能算作同一实际预算下的可用方案。",
  },
};

export const reviewAnchor = (id: string) => "kv-evidence-" + id;

export default function KvEvidenceReview({ problem, children }: { problem: AclGraphProblem; children: ReactNode }) {
  const review = reviews[problem.id];
  if (!review) return null;
  const anchor = reviewAnchor(problem.id);
  const cards = [...problem.papers, ...problem.prs];
  return <section className="kv-review" aria-labelledby={anchor}>
    <header>
      <h3 id={anchor} tabIndex={-1}>{review.question}</h3>
      <KvShareLink to={analysisLink(problem.id) + "#" + anchor} label="复制这组依据" />
    </header>
    <ul className="kv-observations">
      {review.rows.map(row => {
        const card = cards.find(item => item.id === row.card);
        const ref = card?.evidenceRefs.find(item => item.refId === row.ref);
        const href = safeAnalysisUrl(ref?.sourceUrl);
        if (!card || !ref || !href) return null;
        return <li key={card.id} data-evidence={ref.refId}>
          <TopicCardLink to={analysisLink(problem.id, card.id)}>{row.name}</TopicCardLink>
          <p>{row.finding}</p>
          <a href={href} target="_blank" rel="noreferrer" title={ref.section}
            aria-label={row.name + " 原文 · " + (row.sourceLabel ?? ref.section)}>
            <span>{row.sourceLabel ?? ref.section}</span><ArrowUpRight size={14} aria-hidden="true" />
          </a>
        </li>;
      })}
    </ul>
    <p className="kv-review-check"><strong>怎样验证</strong>{review.check}</p>
    {children}
  </section>;
}
