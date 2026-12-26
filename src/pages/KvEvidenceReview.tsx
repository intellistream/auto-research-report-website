import type { ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import { safeAnalysisUrl, type AclGraphProblem } from "./aclgraph-analysis";
import { analysisLink } from "./kv-quantization-data";
import TopicCardLink, { TopicReadingLink } from "./TopicCardLink";
import { guideLink } from "./kv-experiments";
import KvShareLink from "./KvShareLink";
import "./kv-mechanisms.css";

// The card owns the source URL, section, measurements and full interpretation.
// Pin the particular reference used for each short observation within that card.
type Review = {
  question: string;
  rows: { card: string; ref: string; name: string; sourceLabel?: string; finding: string; stage: string }[];
  stages: { id: string; label: string; change: string; limit: string; test: string; example?: [string, string] }[];
  join?: string;
  check: string;
};

export const reviews: Record<string, Review> = {
  "quantization-granularity": {
    question: "同样用低位宽，哪些选择会改变误差？",
    stages: [
      {
        id: "axis", label: "选择分组轴",
        change: "改变哪些数共用一把尺子，异常值影响的通道或位置也会变。",
        limit: "不同论文还改变了编码和异常值处理，困惑度差异无法单独归给量化轴。",
        test: "只换分组轴。若相同字节预算下逐题错误率没有下降，就不能认定更细的分组改善了答题。",
        example: ["调整分组和异常值", guideLink({ split: true }, "kv-quantize-value")],
      },
      {
        id: "scales", label: "写入刻度",
        change: "从预先校准每个头的刻度，到写入时按位置和头重新计算，额外系数会跟着序列增长。",
        limit: "两条 PR 的后端和实现不同，代码能说明系数怎样产生，无法直接比较服务耗时。",
        test: "固定输入分布并单独计时写入。若缩小误差的同时超出写入预算，就应重新选择更新频率。",
        example: ["比较固定与动态刻度", guideLink({}, "kv-calibration")],
      },
    ],
    rows: [
      { stage: "axis", card: "paper-kivi", ref: "KIVI-method", name: "KIVI", finding: "K 的同一通道跨位置共享刻度，V 则在同一位置内跨通道共享刻度。异常值影响的范围随之改变。" },
      { stage: "axis", card: "paper-kvquant", ref: "KVQuant-bits", name: "KVQuant", sourceLabel: "表 1 · 3 位对照", finding: "在 LLaMA-7B 上，三种 3 位方案占用的估算容量相同，WikiText-2 困惑度却从 10.87 到 5.87 不等。" },
      { stage: "scales", card: "pr-vllm-30141", ref: "vLLM-30141", name: "vLLM #30141", sourceLabel: "PR 说明与测试", finding: "FP8 的刻度可以按注意力头预先校准，写缓存和计算注意力时都要使用相应系数。" },
      { stage: "scales", card: "pr-vllm-38378", ref: "vLLM-38378-write", name: "vLLM #38378", sourceLabel: "Triton 写入代码", finding: "写入时为每个位置的每个 KV 头分别计算 K、V 的刻度，两个系数合计占 8 字节。" },
    ],
    check: "想知道分组方向本身的作用，可以先固定码本、异常值处理和校准样本，只换量化轴。若同时换了编码方式，就无法把差异单独归给分组。",
  },
  "model-quality": {
    question: "读回误差减小，整篇文档就能答得更准吗？",
    stages: [
      {
        id: "read", label: "核对读回值",
        change: "修复数值截断后，先检查 V 中出错的行，再看这些行是否参与了答案生成。",
        limit: "两行的误差降低，无法代表所有位置或所有层。",
        test: "用相同输入逐层比对。若出错行没有得到较高注意力权重，就要检查其他位置和层。",
        example: ["分别量化 K 或 V", guideLink({ mode: "v" }, "kv-error")],
      },
      {
        id: "accuracy", label: "逐题验答案",
        change: "给敏感层更多位宽，压缩其他层，观察长文任务里的得分变化。",
        limit: "平均位宽相同，仍可能有不同的元数据开销。LongBench 平均分也会掩盖个别题目的退化。",
        test: "固定实际字节数，在独立题集按答案位置分档。若远端答案从对变错增多，就不能只按均分选方案。",
        example: ["查看逐层分配的得分", analysisLink("model-quality") + "#kv-longbench"],
      },
    ],
    rows: [
      { stage: "read", card: "pr-vllm-70427", ref: "vLLM-70427-rows", name: "vLLM #70427", sourceLabel: "行误差与答题对照", finding: "修正截断后，Llama-3.2-1B 有两行 V 的读回误差明显降低，但 GSM8K 得分仍低于 BF16。" },
      { stage: "accuracy", card: "paper-kvtuner", ref: "KVTuner-longbench", name: "KVTuner", finding: "在 Qwen2.5-7B-Instruct 的 LongBench 测试中，同为平均 4 位，逐层分配的平均分高于统一分配。" },
    ],
    check: "两项工作用的模型和任务不同。要验证局部修复能否改善答题，需对同一模型逐题配对，单列修复后答错的题和被截断的回答。",
  },
  "paged-layout": {
    question: "一页缓存从分配到回收，哪些地方容易漏算？",
    stages: [
      {
        id: "layout", label: "分配页",
        change: "把有效数值与高位补充区、索引和刻度一起放入页内，可容纳的位置数取决于实际布局。",
        limit: "稀疏 C8 与混合位宽页使用不同结构，未标单位的容量也不能换算成显存。",
        test: "让输入跨过一页边界。若分配器的增量大于有效数据，按对齐和空槽逐项解释差额。",
        example: ["从 128 个位置增加到 129 个", guideLink({ occupancy: 129 }, "kv-page-budget")],
      },
      {
        id: "transfer", label: "搬运页",
        change: "卸载时连同每个位置和头的 K、V 系数一起复制，重新加载才能按原刻度解码。",
        limit: "页的逻辑长度没有给出拷贝引擎实际传输的字节数和等待时间。",
        test: "对照未卸载的同一页。若恢复后读回不同，先查系数地址和拷贝范围，再比较带宽。",
      },
      {
        id: "reuse", label: "复用页",
        change: "复用旧页前恢复静态 V 系数，批量回填还能减少主机逐页发起写入的次数。",
        limit: "静态刻度的回填规则不能直接用于随请求重算的刻度。",
        test: "给同一新请求分配新页和旧页。若读回不一致，先核对清零和回填顺序，不能只验吞吐。",
      },
    ],
    rows: [
      { stage: "layout", card: "pr-ascend-11228", ref: "Ascend-11228", name: "Ascend #11228", sourceLabel: "缓存容量表", finding: "A3 稀疏 C8 合并布局后，表中容量变大。原表未标单位，无法直接换算成显存字节数。" },
      { stage: "layout", card: "paper-kitty", ref: "Kitty-layout", name: "Kitty", finding: "读取一页 Key 时，所有通道都有低两位，升到 4 位的通道还要读取额外的高两位。" },
      { stage: "transfer", card: "pr-vllm-48411", ref: "vLLM-48411-width", name: "vLLM #48411", sourceLabel: "页长计算代码", finding: "卸载时要把按位置、按头保存的两套 FP32 系数一起搬走。为对齐留出的空间另计。" },
      { stage: "reuse", card: "pr-ascend-18485", ref: "Ascend-18485", name: "Ascend #18485", sourceLabel: "页重分配与清零", finding: "MXFP8 页交给新请求时，要让静态 V 系数仍然有效，不能把它和旧数据一起清掉。" },
      { stage: "reuse", card: "pr-ascend-24792", ref: "Ascend-24792-steps", name: "Ascend #24792", sourceLabel: "批量回填实现", finding: "回收缓存时批量恢复 V 系数，省去主机逐块发起写入的开销。" },
    ],
    check: "这些工作覆盖不同格式。验证某一种布局时，让新请求复用旧页，对照全新页的读回结果。先确认值和系数一致，再比较实际传输字节与回填耗时。",
  },
  "attention-consumption": {
    question: "读历史和准备当前 Q，分别能省掉什么？",
    join: "两路输入在 QK 点积处汇合，得到权重 P 后再与 V 相乘。",
    stages: [
      {
        id: "history", label: "读取历史 K/V",
        change: "BitDecoding 融合历史块的还原与乘法，减少完整浮点副本的写回与再读取。vLLM #69170 保留原布局，让一条指令多读几个字节。",
        limit: "论文还改了布局和流水调度。向量化读取只减少加载指令，无法据此判断显存总线少传了多少数据。",
        test: "固定 Q 和乘法精度，只换整段或分块还原。若临时读写减少但时延不降，就要检查转换是否占满了计算时间。",
        example: ["回放第 2 步的分块还原", guideLink({ path: "tile", step: 2 }, "kv-cache-reading")],
      },
      {
        id: "query", label: "准备当前 Q",
        change: "vLLM #24914 把当前 Q 的 FP8 量化改写成可融合的操作，编译器有机会把它并入前序计算。",
        limit: "对照两侧都保留 FP8 缓存。它没有比较启用和关闭 KV 量化，也没有单独测量历史 K/V 的还原。",
        test: "保持 K/V 路径不变，只切换 Q 融合。若执行轨迹仍有独立量化调用，就不能把时延变化归给消除该调用。",
      },
    ],
    rows: [
      { stage: "history", card: "paper-bitdecoding", ref: "BitDecoding-mechanism", name: "BitDecoding", sourceLabel: "§III–V · 计算路径", finding: "读取历史 K/V 时，把分块反量化和矩阵乘放进同一内核。Blackwell 上另有原生低精度乘法路径。" },
      { stage: "history", card: "pr-vllm-69170", ref: "vLLM-69170-width", name: "vLLM #69170", sourceLabel: "对齐宽度示例", finding: "头维度 128 的示例中，每次读 K 的 8 字节或 V 的 4 字节。两种实现的缓存占用相同。" },
      { stage: "query", card: "pr-vllm-24914", ref: "vLLM-24914", name: "vLLM #24914", sourceLabel: "改动说明与实测", finding: "每次生成都要准备当前的 Q。保持 FP8 缓存不变，把 Q 的量化改写成编译器能融合的操作。" },
    ],
    check: "固定输出长度，逐档增加历史长度，分别计时 Q 的准备和历史 K/V 的读取。若只优化了 Q，就不能用总时延变化估计 K/V 反量化的成本。",
  },
  "serving-benefit": {
    question: "吞吐变高时，还有哪些条件跟着变了？",
    stages: [
      {
        id: "load", label: "对齐负载",
        change: "输入是否共用前缀、计时是否包括预填充，都会改变单位时间内需要完成的工作。",
        limit: "A3 的 128K 对照改变了在途请求数与计时范围。另一组 GQA 的 64K 对照同时改变前缀缓存与并发。都无法单独说明并发的影响。",
        test: "固定到达率、前缀策略和计时范围。若首字等待超标，单看稳定阶段的吞吐无法说明服务达标。",
        example: ["核对 A3 首字时延", analysisLink("serving-benefit") + "#kv-a3-ttft"],
      },
      {
        id: "token", label: "逐步生成",
        change: "只在长历史层启用低精度缓存，让短滑窗层保留原精度，改变了每一步的转换工作量。",
        limit: "单卡 H100 上的生成间隔与模型的滑窗结构有关，不能直接外推到另一种层结构。",
        test: "在同一输入上逐层开关并检查实际算子。若转换耗时未下降，就要查算子选择与调度。",
      },
      {
        id: "finish", label: "整批结束",
        change: "每秒生成的 token 增多时，如果答案也变长，最后一个请求仍可能更晚完成。",
        limit: "双卡 910B2 的两轮输出量不同，且每种配置只跑一轮，无法回答等输出时的实际耗时。",
        test: "先固定每题输出长度并重复计时，再允许自然结束。若只有前者变快，就不能承诺用户更早收到完整答案。",
        example: ["切换实际输出与等量假设", analysisLink("serving-benefit") + "#kv-batch-observed"],
      },
    ],
    rows: [
      { stage: "finish", card: "paper-rethinking", ref: "Rethinking-length", name: "Rethinking KV", finding: "部分请求在压缩缓存后生成了更长的回答，用户可能等得更久。" },
      { stage: "finish", card: "pr-hust-693", ref: "HUST-693-mmlu", name: "HUST #693", sourceLabel: "MMLU-Pro 配对记录", finding: "双卡 910B2 的两种配置各完成 200 个请求。动态 INT8 每秒生成的 token 更多，每秒完成的请求却略少。" },
      { stage: "token", card: "pr-vllm-33695", ref: "vLLM-33695", name: "vLLM #33695", sourceLabel: "生成间隔对照表", finding: "单卡 H100 的 gpt-oss-20b 长输入测试中，短滑窗层保留 BF16 比全层使用 FP8 的生成间隔更短。" },
      { stage: "load", card: "pr-ascend-25441", ref: "A3-load", name: "Ascend #25441", sourceLabel: "A3 的两组 128K 数据", finding: "A3 的两组 128K 实验中，一组只统计稳定生成阶段，另一组包含输入处理并共享了前缀。两组的在途请求数也不同。" },
      { stage: "load", card: "pr-ascend-21570", ref: "QFA-rows", name: "Ascend #21570", sourceLabel: "GQA 四组负载", finding: "相对各自的 BF16 基线，64K 无前缀缓存、并发 2 的 TPOT 增加 3.0%，前缀缓存 90%、并发 7 的 TPOT 降低 7.9%。" },
    ],
    check: "若目标是让用户更快收到完整回答，先在相同到达率下检查首字和整条请求的耗时。还要核对输出长度和排队时间，才能解释总耗时的变化。",
  },
  "budget-tradeoff": {
    question: "同样说预算固定，究竟固定了什么？",
    stages: [
      {
        id: "count", label: "核定可用字节",
        change: "从设备总预算中扣除模型、激活和其他占用，剩余空间才可用于缓存。",
        limit: "按公式估计的上限没有包含每个分配器的碎片与运行时峰值。",
        test: "记录同一模型的实际峰值。若某个候选超限，先把它移出等预算对比。",
      },
      {
        id: "allocate", label: "分配位宽和位置",
        change: "可以让重要块保留高精度，其他块降低位宽或舍弃，换取更多可见历史。",
        limit: "平均位宽没有说明哪一段被丢弃，也没有计入全部索引与对齐费用。",
        test: "标记每条答案所需证据。若关键段已经丢失，单独提高剩余段的精度无法找回它。",
        example: ["看同一段证据如何丢失", analysisLink("budget-tradeoff") + "#kv-budget-16"],
      },
      {
        id: "outcome", label: "比较任务得分",
        change: "把同一名义预算分给更多位置或更高位宽，检索和代码补全可能偏好不同档位。",
        limit: "位置数乘位宽相同，实占空间仍可能不同。",
        test: "固定实占上限，按任务和答案位置逐题复核。若排序发生变化，就不能直接沿用名义预算下的选择。",
        example: ["按任务看三档结果", analysisLink("budget-tradeoff") + "#kv-budget-table"],
      },
    ],
    rows: [
      { stage: "outcome", card: "paper-more-tokens", ref: "MoreTokens-table", name: "More Tokens", sourceLabel: "§7.1 · 表 2", finding: "固定位置数与位宽的乘积后，检索和代码补全得分最高的档位不同。" },
      { stage: "allocate", card: "paper-hqekv", ref: "HqeKV-method", name: "HqeKV", sourceLabel: "§3.2–3.5 · 式 3", finding: "给定目标平均位宽，联合选择不同位宽的块各占多少、丢弃多少。各块可以使用不同精度。" },
      { stage: "count", card: "paper-kv-pareto", ref: "KVPareto-memory", name: "KV Pareto", sourceLabel: "附录 I · 式 6–8", finding: "估算总内存时，除 KV 缓存外，还计入模型参数与激活峰值。" },
    ],
    check: "用同一分配器记录峰值占用，再比较质量。若某一档因额外索引或整页分配超出上限，就不能算作同一实际预算下的可用方案。",
  },
};

export const reviewAnchor = (id: string) => "kv-evidence-" + id;
const opportunityAnchor = (id: string) => "kv-opportunity-" + id;
const mechanismAnchor = (id: string, step: string) => "kv-mechanism-" + id + "-" + step;
const referenceAnchor = (ref: string) => "kv-source-" + ref;
const stageLink = (id: string, step: string) => analysisLink(id) + "#" + mechanismAnchor(id, step);

export function opportunityNavigation(problem: AclGraphProblem) {
  return {
    anchor: opportunityAnchor(problem.id),
    links: <nav className="kv-opportunity-links" aria-label={problem.shortTitle + "研究机会定位"}>
      {reviews[problem.id].stages.map(stage => <Link key={stage.id} to={stageLink(problem.id, stage.id)}>
        {stage.label} ↓
      </Link>)}
    </nav>,
  };
}

function Mechanism({ id, review, selected }: { id: string; review: Review; selected: string }) {
  const { state } = useLocation();
  const current = stageLink(id, selected);
  return <div className="kv-mechanism" id={mechanismAnchor(id, selected)} tabIndex={-1}
    role="group" aria-label="机制与验证方法">
    <nav className="kv-stages" aria-label="选择要核对的环节" data-branches={!!review.join}>
      {review.stages.map(stage => <Link key={stage.id} to={stageLink(id, stage.id)} state={state}
        aria-current={selected === stage.id ? "step" : undefined}>{stage.label}</Link>)}
    </nav>
    {review.join && <p className="kv-stage-join">{review.join}</p>}
    {review.stages.map(stage => <div key={stage.id} className="kv-stage-reading" hidden={selected !== stage.id}>
      <p><strong>改动</strong>{stage.change}</p>
      <p><strong>边界</strong>{stage.limit}</p>
      <p><strong>怎样检验</strong>{stage.test}</p>
      <nav className="kv-stage-sources" aria-label={stage.label + "对应材料"}>
        {review.rows.filter(row => row.stage === stage.id).map(row =>
          <Link key={row.ref} to={analysisLink(id) + "#" + referenceAnchor(row.ref)}>定位 {row.name}</Link>)}
        {stage.example && <TopicReadingLink to={stage.example[1]}>{stage.example[0]}</TopicReadingLink>}
      </nav>
    </div>)}
    <nav className="kv-stage-footer" aria-label="环节定位">
      <Link to={analysisLink(id) + "#" + opportunityAnchor(id)}>↑ 回到研究机会</Link>
      <KvShareLink to={current} label="复制本环节" />
    </nav>
  </div>;
}

export default function KvEvidenceReview({ problem, children }: { problem: AclGraphProblem; children: ReactNode }) {
  const { hash } = useLocation();
  const review = reviews[problem.id];
  if (!review) return null;
  const anchor = reviewAnchor(problem.id);
  const fragment = hash.slice(1);
  const selected = review.rows.find(row => referenceAnchor(row.ref) === fragment)?.stage
    ?? review.stages.find(stage => mechanismAnchor(problem.id, stage.id) === fragment)?.id
    ?? review.stages[0].id;
  const cards = [...problem.papers, ...problem.prs];
  return <section className="kv-review" aria-labelledby={anchor}>
    <header>
      <h3 id={anchor} tabIndex={-1}>{review.question}</h3>
      <KvShareLink to={analysisLink(problem.id) + "#" + anchor} label="复制这组依据" />
    </header>
    <Mechanism id={problem.id} review={review} selected={selected} />
    <ul className="kv-observations">
      {review.rows.map(row => {
        const card = cards.find(item => item.id === row.card);
        const ref = card?.evidenceRefs.find(item => item.refId === row.ref);
        const href = safeAnalysisUrl(ref?.sourceUrl);
        if (!card || !ref || !href) return null;
        return <li key={card.id} data-evidence={ref.refId} id={referenceAnchor(row.ref)} tabIndex={-1}
          data-matched={selected === row.stage}>
          <div className="kv-observation-name">
            <TopicCardLink to={analysisLink(problem.id, card.id)}>{row.name}</TopicCardLink>
            <Link to={stageLink(problem.id, row.stage)} aria-label={"从 " + row.name + " 返回对应环节"}>
              ↑ {review.stages.find(stage => stage.id === row.stage)?.label}
            </Link>
          </div>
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
