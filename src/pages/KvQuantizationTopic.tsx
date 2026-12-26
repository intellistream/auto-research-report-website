import { useEffect, useRef, useState } from "react";
import { createPath, Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import { ArrowDown } from "lucide-react";
import AclGraphAnalysis from "./AclGraphAnalysis";
import TopicCardLink, { TopicReadingLink, useReadingReturn } from "./TopicCardLink";
import KvEvidenceReview, { opportunityNavigation, reviewAnchor } from "./KvEvidenceReview";
import { qualityPairId } from "./kv-quality";
import KvGuideNav from "./KvGuideNav";
import KvShareLink from "./KvShareLink";
import KvQualityEvidence from "./KvQualityEvidence";
import KvA3Evidence from "./KvA3Evidence";
import { KvAscendDiagnosis, KvQfaComparison } from "./KvAscendEvidence";
import { qfaCase } from "./kv-qfa";
import KvBatchDuration from "./KvBatchDuration";
import KvPageBudget, { PageBoundaryTable } from "./KvPageBudget";
import KvAttentionError from "./KvAttentionError";
import KvAttentionReplay, { cacheReadingId, vectorReadingId } from "./KvAttentionReplay";
import KvBudgetTradeoff from "./KvBudgetTradeoff";
import { kvMatcher } from "./kv-search";
import { a3Case, findExperiments, hbmAnchor, inputSizes, guideLink, guideParams, readGuideSelection, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import KvQuantizationExample, { KvCalibration } from "./KvQuantizationExample";
import { resolveAclGraphSearch } from "./analysis-search";
import TopicDetailLayout from "./TopicDetailLayout";
import relatedMods from "virtual:topic-related-mods/kv-quantization";
import type { Topic } from "./TopicPages";
import { getAclGraphAnalysisStats, type AclGraphProblem } from "./aclgraph-analysis";
import { experimentRecovery, experimentScope, KvMethodComparison, KvPlatformComparison } from "./KvQuantizationComparisons";
import { analysisLink, kvTopicPath as path, kiviWindowSources, kvAscendBenchmark, kvFp8Benchmark, kvQuantizationProblems, kvQueryFusionBenchmark } from "./kv-quantization-data";
import "./kv-quantization.css";
import "./kv-reading.css";
import "./kv-lab.css";

const { min: minInputTokens, max: maxInputTokens } = inputSizes;
type GuideProps = { selection: GuideSelection; change: ChangeSelection };
const inputExamples = [
  { label: "较短文档", tokens: 4_000 },
  { label: "较长文档", tokens: 64_000 },
] as const;
const sections = [
  { id: "guide", label: "导引", search: "" },
  { id: "analysis", label: "专题剖析", search: "view=analysis" },
] as const;

export const kvQuantizationStats = getAclGraphAnalysisStats(kvQuantizationProblems);

function FollowUpLinks({ problem }: { problem: AclGraphProblem }) {
  return <ul className="kv-progress-links" aria-label={`${problem.shortTitle}延伸阅读`}>
    {(problem.id === "quantization-granularity" || problem.id === "model-quality") && <li>
      <Link to={path + "#kv-calibration"}>动手对比固定刻度与写入时重算</Link>
    </li>}
    {problem.id === "quantization-granularity" && <li>
      <Link to={analysisLink("model-quality")}>怎样验证分组后的质量？</Link>
    </li>}
    {problem.id === "attention-consumption" && <li>
      <Link to={analysisLink("serving-benefit") + "#kv-benefit-cases"}>算得快，整批就会更早完成吗？</Link>
    </li>}
    {problem.id === "paged-layout" && <li>
      <Link to={analysisLink("attention-consumption")}>低比特页怎样参与计算？</Link>
    </li>}
    {problem.id === "quantization-granularity" && <li>
      <Link to={`${path}#kv-methods`}>对照五种方法与 2 至 4 位的质量差异</Link>
    </li>}
    {problem.id === "model-quality" && <li>
      <TopicCardLink to={analysisLink("quantization-granularity", "paper-kvquant")}>KVQuant 的困惑度对照</TopicCardLink>
    </li>}
    {problem.id === "model-quality" && <li>
      <TopicCardLink to={analysisLink("serving-benefit", "pr-hust-693")}>MMLU-Pro 和 GSM8K 的评分条件</TopicCardLink>
    </li>}
    {problem.id === "serving-benefit" && <li>
      <Link to={`${path}#kv-platforms`}>按硬件、输入长度与并发查看对照</Link>
    </li>}
    {problem.id === "serving-benefit" && <li>
      <a href={kvFp8Benchmark.url} target="_blank" rel="noreferrer">vLLM 的单 H100 对照（图 2、表 3）</a>
    </li>}
    {problem.id === "model-quality" && <li>
      <Link to={analysisLink("budget-tradeoff") + "#kv-budget-16"}>修订日期没存下来，还是读错了？</Link>
    </li>}
    {problem.id === "budget-tradeoff" && <li>
      <Link to={analysisLink(problem.id) + "#kv-budget-table"}>比较检索与代码补全</Link>
    </li>}
  </ul>;
}

const groupingExample = [
  [0.2, 0.3, 0.5],
  [0.4, 8, 0.2],
  [0.1, 0.4, 0.3],
] as const;

function KvGroupingFigure() {
  return <figure className="kv-problem-inset" aria-labelledby="kv-grouping-title">
    <figcaption id="kv-grouping-title">K 和 V 的缩放系数分别由哪些值共享？</figcaption>
    <p>每行是一个 token，每列是一个通道（向量中的一个位置）。以 KIVI 为例，每张表内同色的值共享一个缩放系数。</p>
    <div className="kv-grouping-grid">
      {(["K", "V"] as const).map(kind => <table key={kind} className="kv-grouping-table">
        <caption>{kind === "K" ? "K 按通道，同一列一组" : "V 按 token，同一行一组"}</caption>
        <thead><tr>
          <th scope="col">位置</th>
          {groupingExample[0].map((_, channel) => <th key={channel} scope="col">通道 {channel + 1}</th>)}
        </tr></thead>
        <tbody>
          {groupingExample.map((row, token) => <tr key={token}>
            <th scope="row">Token {token + 1}</th>
            {row.map((value, channel) => <td key={channel} data-group={kind === "K" ? channel : token}>
              {value === 8 ? <strong className="kv-grouping-outlier">{value}</strong> : value}
            </td>)}
          </tr>)}
        </tbody>
      </table>)}
    </div>
    <p>图中数值用于示意。黄色标出含有异常值 8 的一组。较大的数值范围会让低比特刻度变稀，普通值更难表示准确。在 K 里受影响的是第二列，在 V 里受影响的是第二行。</p>
    <details className="kv-window-example">
      <summary>首次读入 136 个 token，最后几个会保留为浮点？</summary>
      <p>分组决定哪些数值共享刻度。写缓存时还要决定何时压缩，以及把最近多少个 token 留为浮点。假设窗口是 128，一次读入 136 个有效 token，两份实现写出的缓存如下。</p>
      <table className="kv-serving-table kv-result-table">
        <caption>首次写入后的 token 数，每格依次列出已量化和仍为浮点的数量</caption>
        <thead><tr><th scope="col">实现</th><th scope="col">K（量化 / 浮点）</th><th scope="col">V（量化 / 浮点）</th></tr></thead>
        <tbody>
          <tr><th scope="row">KIVI 作者的 Llama 实现</th><td>128 / 8</td><td>8 / 128</td></tr>
          <tr><th scope="row">昇腾插件的 KIVI INT4 实现</th><td>128 / 8</td><td>128 / 8</td></tr>
        </tbody>
      </table>
      <p>作者实现让 K 先写满一窗，V 则保留最近一窗。昇腾插件首次写入时对 K 和 V 一起压缩完整窗口，剩余 8 个进入各自的浮点缓冲。后续逐 token 追加时，插件的 K 按整窗转存，V 在窗口已满时转存最老的一个。</p>
      <p>表中数量按代码的写入规则推算。昇腾代码见公开原件包内 <code>kivi_int4/attention_backend.py</code> 的 <code>_write_kivi_prefill_cache</code>。<a href={kiviWindowSources.authors} target="_blank" rel="noreferrer">作者的写入代码</a> · <a href={kiviWindowSources.ascend} target="_blank" rel="noreferrer">昇腾插件源码归档</a></p>
    </details>
    <p><TopicCardLink to={analysisLink("quantization-granularity", "paper-kivi")}>读 KIVI 的分组实验</TopicCardLink> · <Link to={`${path}#kv-quantize-value`}>试着改一组数的刻度</Link></p>
  </figure>;
}

function KvPageLifecycleFigure() {
  return <figure className="kv-problem-inset kv-page-figure" aria-labelledby="kv-page-figure-title">
    <figcaption id="kv-page-figure-title">同一块显存页，怎样先后给两个请求用？</figcaption>
    <p>还是长文摘要的例子。对请求来说，逻辑页表示它自己的第几页。对显存来说，物理页表示实际存放位置。引擎用一张<strong>块表</strong>记录两者的对应关系。</p>
    <ol className="kv-page-lifecycle" role="list">
      <li>
        <h3>写入请求 A 的缓存</h3>
        <div className="kv-page-mapping">
          <span>A 的第 2 页</span><span aria-hidden="true">→</span><strong>物理页 12</strong>
        </div>
        <p>处理 A 的文档时，引擎把第二段的低比特 K/V 写到物理页 12，并在 A 的块表里登记这个位置。</p>
      </li>
      <li>
        <h3>生成时查表读取</h3>
        <div className="kv-page-mapping">
          <strong>物理页 12</strong><span aria-hidden="true">→</span><span>低比特 K/V</span>
        </div>
        <p>Attention 查 A 的块表找到页 12，再按缓存格式获取低比特值和它们的缩放信息。缩放系数用错，同一个低比特值就可能被解释成别的数。</p>
        <p><Link to={`${path}#${cacheReadingId}`}>接着看三条 Attention 路径</Link></p>
      </li>
      <li>
        <h3>回收后分给请求 B</h3>
        <div className="kv-page-mapping">
          <span>B 的第 1 页</span><span aria-hidden="true">→</span><strong>物理页 12</strong>
        </div>
        <p>请求 A 结束、页 12 可以回收时，引擎把它分给 B，更新块表，写入 B 的 K/V，并准备读取新数据所需的缩放信息。</p>
      </li>
    </ol>
    <div className="kv-problem-example">
      <p><strong>昇腾 MXFP8 的做法。</strong>v2 worker 清零旧 K/V 时保留静态 V 缩放系数，重新分配页时恢复该系数。<TopicCardLink to={analysisLink("paged-layout", "pr-ascend-18485")}>看 PR #18485 的实现和验证</TopicCardLink></p>
    </div>
    <p>另一种做法见昇腾的分组查询注意力（GQA）。K、K 的反量化系数与 V 分区存放。读一页时同时定位这三段，V 的系数来自检查点。
      {" "}<TopicCardLink to={analysisLink("serving-benefit", "pr-ascend-21570")}>看 #21570 的分页约定</TopicCardLink>
    </p>
    <PageBoundaryTable />
    <p><a href="https://arxiv.org/pdf/2309.06180#page=6" target="_blank" rel="noreferrer">块表原理见 PagedAttention 图 6</a></p>
  </figure>;
}

function KvServingEvidence() {
  const benchmark = kvQueryFusionBenchmark;
  return <section className="kv-problem-inset" aria-labelledby="kv-serving-metrics-title">
    <h3 id="kv-serving-metrics-title" tabIndex={-1}>服务出现这些现象时，先看哪些指标？</h3>
    <table className="kv-serving-table" aria-labelledby="kv-serving-metrics-title">
      <thead><tr><th scope="col">现象</th><th scope="col">先查什么</th><th scope="col">相关证据</th></tr></thead>
      <tbody>
        <tr>
          <th scope="row">显存紧张，请求进不来</th>
          <td>KV 页池用了多少，是否有请求被暂停以腾出缓存，以及满足时延目标的请求吞吐。</td>
          <td><TopicCardLink to={analysisLink("paged-layout", "pr-ascend-11228")}>Ascend C8 的容量对照</TopicCardLink></td>
        </tr>
        <tr>
          <th scope="row">首个 token 等得久</th>
          <td>首 token 延迟（TTFT），再看排队和处理输入各花了多久。</td>
          <td><TopicCardLink to={analysisLink("attention-consumption", "pr-vllm-24914")}>Q 量化融合的服务对照</TopicCardLink></td>
        </tr>
        <tr>
          <th scope="row">开始输出后生成慢</th>
          <td>相邻 token 的间隔（ITL）、实际走的 Attention 路径，以及最终生成了多少 token。</td>
          <td><TopicCardLink to={analysisLink("serving-benefit", "paper-rethinking")}>输出长度与请求耗时</TopicCardLink></td>
        </tr>
      </tbody>
    </table>
    <div className="kv-problem-example">
      <h4>生成间隔缩短时，首 token 也会更早吗？</h4>
      <p>vLLM PR #24914 对照 Q 量化可融合前后的服务表现。测试中，中位 ITL 为 <strong>{benchmark.medianItl}</strong>，中位 TTFT 为 <strong>{benchmark.medianTtft}</strong>。两者变化方向相反，完整请求耗时还要结合实际输出长度。</p>
      <p className="kv-serving-conditions">{benchmark.conditions} · 该组数据仅报告一次对照。<a href={benchmark.url} target="_blank" rel="noreferrer">查看原始测试表</a></p>
    </div>
    <h4 id="kv-benefit-cases" tabIndex={-1}>每秒输出更多，整批请求会更早结束吗？</h4>
    <p>先分别比较每组实验自己的基线。<strong>整批耗时 = 实际输出总量 ÷ 整批平均输出速率</strong>，两项必须取自同一批请求、同一段计时。</p>
    <div className="kv-outcomes">
      <div>
        <h4>吞吐提高，整批也更快</h4>
        <strong>672.6 → 585.2 秒</strong>
        <p>单张 H100，Llama-3.1-8B，FlashAttention-3。并发 8，共 150 个请求，输入约 2 万、输出约 2 千个 token，长度浮动 ±15%。缓存从 BF16 换成 FP8，输出速率从 450.3 升至 517.5 token/s，耗时缩短约 13%。该表未给出同批质量。</p>
        <a href={kvFp8Benchmark.url.split("#")[0] + "#throughput-under-load"} target="_blank" rel="noreferrer">vLLM 表 4</a>
      </div>
      <div>
        <h4>吞吐提高，整批反而更晚</h4>
        <strong>669.64 → 671.25 秒</strong>
        <p>双卡 910B2 的 MMLU-Pro 测试中，换用动态 INT8 后，每秒输出的 token 多了 2.18%，实际生成的 token 却多了 2.42%。按原始数据复算，输出量增加得更多，整批耗时增加约 0.24%。</p>
        <a href={kvAscendBenchmark.quickTest} target="_blank" rel="noreferrer">核对 200 题单轮记录</a>
        <Link to={analysisLink("serving-benefit") + "#kv-batch-observed"}>切换输出量，看整批耗时怎样变</Link>
      </div>
    </div>
    <p>两项实验的模型、缓存格式和请求都不同，无法从中分离硬件的影响。要定位差异，先在同一服务固定输入、输出长度和并发，核实实际算子与回退路径。再允许自然结束，按题复核输出量、质量和耗时。</p>
    <KvShareLink to={analysisLink("serving-benefit") + "#kv-benefit-cases"} label="复制收益案例链接" />
    <KvAscendDiagnosis />
    <KvA3Evidence />
    <KvQfaComparison />
    <h4 id="kv-ascend-results" tabIndex={-1}>同一批题换成 INT8，双卡昇腾 910B2 上发生了什么？</h4>
    <p>{kvAscendBenchmark.conditions}</p>
    <table className="kv-serving-table kv-result-table kv-service-pair">
      <caption>MMLU-Pro 固定 200 题，每种配置各跑一轮</caption>
      <thead><tr><th scope="col">观察指标</th><th scope="col">默认 KV（BF16）</th><th scope="col">动态 INT8 KV</th></tr></thead>
      <tbody>{kvAscendBenchmark.mmluRows.map(([metric, baseline, int8]) => <tr key={metric}>
        <th scope="row">{metric}</th><td data-label="BF16">{baseline}</td><td data-label="INT8">{int8}</td>
      </tr>)}</tbody>
    </table>
    <p><strong>每秒生成多少个 token，每秒完成多少个请求？</strong> 两组都完成了 200 个请求。用实际输出量除以整批耗时，INT8 的输出速率高了 2.18%。用完成的请求数除以各自的整批耗时，每秒完成的请求反而少了约 0.24%。</p>
    <details className="kv-attention-details">
      <summary>查看计时和截断规则</summary>
      <p>从客户端最早提交到最后一条响应收完，不含启动、加载和编译。首 token 延迟（TTFT）计到第一个非空内容到达。后续 token 的平均用时（TPOT）先逐请求计算，再取平均。思考文本也计入输出量。</p>
      <p>每题最多输出 8,192 个 token。两组各有 21 题达到上限，仍计入评分。最大序列数设为 200，实际同时运行的请求数还受调度影响。<a href={kvAscendBenchmark.quickTest} target="_blank" rel="noreferrer">核对未舍入的测试记录</a></p>
    </details>
    <details className="kv-attention-details" id={hbmAnchor}>
      <summary>KV 容量增加约 78%，显存占用也会相应下降吗？</summary>
      <p>表中容量表示给定内存预算能存下多少个 token。每个 token 占用变小，引擎可以把腾出的空间继续分给缓存页。</p>
      <p>原报告已纠正显存（HBM）读数为零的解析错误。按同一时刻两卡的占用量相加，默认 KV 和 INT8 各自采到的峰值为 113,817 和 113,255 MB。INT8 组漏采了开头一段，两组生成长度也不同，无法据此算出同负载下能省多少显存。<a href={kvAscendBenchmark.quickTest} target="_blank" rel="noreferrer">查阅显存采样和纠错记录</a></p>
      <KvShareLink to={analysisLink("serving-benefit") + "#" + hbmAnchor} label="复制显存采样说明" />
    </details>
    <p>INT8 这一轮多生成了 16,695 个 token，用户平均多等了 5.61 秒才看到首个 token，整批题晚了 1.61 秒完成。<Link to={analysisLink("model-quality") + "#kv-pairs"}>多答对 3 题，哪些题的对错变了？</Link></p>
    <KvShareLink to={analysisLink("serving-benefit") + "#kv-ascend-results"} label="复制这组计时对照" />
    <KvBatchDuration />
    <p id="kv-gsm8k" tabIndex={-1}><strong>换一组题看质量。</strong>独立的 GSM8K 前 200 题中，默认 KV 答对 194 题（97.0%），动态 INT8 答对 195 题（97.5%）。实际输入为 761–1,654 个 token，客户端并发 8。仅 1 题从错变对，其余 199 题的对错一致。两组分别有 1、2 题达到输出长度上限，均计入分母。<a href={kvAscendBenchmark.gsm8k} target="_blank" rel="noreferrer">GSM8K 评分与截断记录</a></p>
    <KvShareLink to={analysisLink("serving-benefit") + "#kv-gsm8k"} label="复制 GSM8K 链接" />
    <p><strong>换长输入看速率。</strong>另用重复文本、并发 8、输出 512 个 token 测试。把停止接收请求后等待剩余请求完成的时间也算进去，4,096 和 16,384 个输入 token 下，INT8 的输出速率分别比默认 KV 低 3.96% 和 12.02%。这组合成输入只测了性能。<TopicCardLink to={analysisLink("serving-benefit", "pr-hust-693")}>查看平台适配条件与实验边界</TopicCardLink></p>
  </section>;
}

function RelatedEvidence(problem: AclGraphProblem) {
  return <>
    <KvEvidenceReview problem={problem}><FollowUpLinks problem={problem} /></KvEvidenceReview>
    <ProblemExample problem={problem} />
  </>;
}

function ProblemExample({ problem }: { problem: AclGraphProblem }) {
  if (problem.id === "budget-tradeoff") return <KvBudgetTradeoff />;
  if (problem.id === "model-quality") return <KvQualityEvidence />;
  if (problem.id === "quantization-granularity") return <KvGroupingFigure />;
  if (problem.id === "attention-consumption") return <p className="kv-quant-links">
    <Link to={`${path}#${cacheReadingId}`}>看同一份缓存的三种计算路径</Link>
    <TopicReadingLink to={guideLink({ path: "tile" }, vectorReadingId)}>看同样 8 字节怎样分次读取</TopicReadingLink>
    <TopicCardLink to={analysisLink("serving-benefit", "pr-ascend-21570")}>昇腾 GQA 读取 INT8 页要满足什么条件？</TopicCardLink>
  </p>;
  if (problem.id === "serving-benefit") return <KvServingEvidence />;
  return null;
}

export { KvQuantizationTopicCard } from "./TopicDirectoryCards";

function cacheSizeLabel(gib: number) {
  return gib < 1
    ? `${Math.round(gib * 1024)} MiB`
    : `${gib.toLocaleString("en", { maximumFractionDigits: 2 })} GiB`;
}

function cacheSize(inputTokens: number) {
  // Llama-3.1-8B has 32 layers, each with 8 KV heads of size 128, for K and V.
  const bf16GiB = inputTokens * 32 * 8 * 128 * 2 * 2 / 1024 ** 3;
  return { bf16GiB, fp8GiB: bf16GiB / 2, width: inputTokens / maxInputTokens * 100 };
}

function CacheSizeFigure({ bf16GiB, fp8GiB, width }: ReturnType<typeof cacheSize>) {
  return <figure className="kv-quant-figure">
    <figcaption>输入处理完，要存多少 K/V？</figcaption>
    <p>Llama-3.1-8B 有 32 层，每层有 8 个 KV 头，每头 128 维。每个输入 token 的 K 和 V 合计占 128 KiB（BF16）或 64 KiB（FP8）。</p>
    <div className="kv-size-bars" data-selection-ignore="true">
      <div className="kv-series-bf16"><span>BF16</span><span className="kv-size-track" aria-hidden="true"><i style={{ width: `${width}%` }} /></span><strong>{cacheSizeLabel(bf16GiB)}</strong></div>
      <div className="kv-series-fp8"><span>FP8</span><span className="kv-size-track" aria-hidden="true"><i style={{ width: `${width / 2}%` }} /></span><strong>{cacheSizeLabel(fp8GiB)}</strong></div>
    </div>
    <p>图中只计输入所占的 K/V 数据。实际显存还包括缩放系数、对齐、页内空槽及其他运行时用量。</p>
  </figure>;
}

const itlTicks = [6, 8, 10, 12];
const tokenTicks = [minInputTokens, 30_000, 60_000, 90_000, maxInputTokens];
const plotX = (tokens: number) => (tokens - minInputTokens) / (maxInputTokens - minInputTokens) * 100;
const plotY = (ms: number) => (12 - ms) / 6 * 100;

function fittedIntervals(inputTokens: number) {
  return kvFp8Benchmark.fits.map(fit => ({
    format: fit.format,
    className: `kv-series-${fit.format.toLowerCase()}`,
    latency: fit.intercept + fit.slope * inputTokens,
    startY: plotY(fit.intercept + fit.slope * minInputTokens),
    endY: plotY(fit.intercept + fit.slope * maxInputTokens),
  }));
}

function DecodeLatencyFigure({ series, selectedX }: { series: ReturnType<typeof fittedIntervals>; selectedX: number }) {
  return <figure className="kv-quant-figure kv-itl-figure">
    <figcaption>开始生成后，每个 token 要等多久？</figcaption>
    <p>{kvFp8Benchmark.conditions}</p>
    <div className="kv-itl-chart" aria-hidden="true">
      <span className="kv-itl-unit">ITL（ms）</span>
      <div className="kv-itl-plot">
        {itlTicks.map(tick => <div className="kv-itl-gridline" key={tick} style={{ top: `${plotY(tick)}%` }} />)}
        <div className="kv-itl-break-even" style={{ left: `${plotX(kvFp8Benchmark.breakEvenTokens)}%` }} />
        <div className="kv-itl-cursor" style={{ left: `${selectedX}%` }} />
        {series.map(({ format, className, latency, startY, endY }) => <div key={format} className={className}>
          <div className="kv-itl-trend" style={{
            clipPath: `polygon(0 calc(${startY}% - 1.5px), 100% calc(${endY}% - 1.5px), 100% calc(${endY}% + 1.5px), 0 calc(${startY}% + 1.5px))`,
          }} />
          <div className="kv-itl-point" style={{ left: `${selectedX}%`, top: `${plotY(latency)}%` }} />
        </div>)}
        {itlTicks.map(tick => <span className="kv-itl-y" key={tick} style={{ top: `${plotY(tick)}%` }}>{tick}</span>)}
        {tokenTicks.map(tick => <span className="kv-itl-x" key={tick} style={{ left: `${plotX(tick)}%` }}>{tick / 1000}K</span>)}
      </div>
      <span className="kv-itl-x-title">输入 token 数</span>
    </div>
    <dl className="kv-itl-values" aria-label="所选长度的 ITL 拟合值" data-selection-ignore="true">
      {series.map(({ format, className, latency }) => <div key={format} className={className}>
        <dt>{format}</dt><dd>{latency.toFixed(2)} ms</dd>
      </div>)}
    </dl>
    <p>虚线是两条拟合线的交点，约为 7,000 个输入 token。换模型或硬件，交点会变。</p>
    <details className="kv-attention-details">
      <summary>怎样复算这两条线？</summary>
      <p>把输入 token 数除以 1,000 得到 x。按 vLLM 图 2 公布的系数，BF16 的间隔约为 6.44 + 0.0437 × x 毫秒，FP8 约为 6.58 + 0.0237 × x 毫秒。用这些舍入后的系数算得交点为 7,000，原文表 3 报告 7,010。</p>
      <p>滑块显示按拟合曲线推算的间隔。它只描述开始生成后的等待，不含首字延迟。</p>
    </details>
  </figure>;
}

function lengthEstimate(inputTokens: number) {
  const size = cacheSize(inputTokens);
  const series = fittedIntervals(inputTokens);
  const [bf16, fp8] = series;
  const difference = Math.round((fp8.latency - bf16.latency) * 100);
  const interval = difference === 0 ? "两者接近" :
    (difference > 0 ? "增加 " : "缩短 ") + (Math.abs(difference) / 100).toFixed(2) + " ms";
  return { size, series, interval, saved: cacheSizeLabel(size.bf16GiB - size.fp8GiB) };
}

function LengthExamples({ selection }: Pick<GuideProps, "selection">) {
  return <figure className="kv-first-example" aria-label="输入长度与生成间隔">
    <figcaption>同样把 K/V 减半，下一步要等多久？</figcaption>
    <p>单张 H100 · Llama-3.1-8B · 并发 1 · 输出 128 个 token · BF16 换 FP8</p>
    <div className="kv-length-links">
      {inputExamples.map(({ label, tokens }) => {
        const { interval, saved } = lengthEstimate(tokens);
        return <TopicReadingLink key={tokens} to={guideLink({ ...selection, tokens }, "kv-size-latency")}>
          <strong>{label} · {tokens.toLocaleString("zh-CN")} token <ArrowDown size={15} aria-hidden="true" /></strong>
          <span>缓存少占 <b>{saved}</b></span>
          <span>生成间隔<b>{interval}</b></span>
        </TopicReadingLink>;
      })}
    </div>
    <p>只估算输入的 K/V 数据量。生成间隔是按 <a href={kvFp8Benchmark.url} target="_blank" rel="noreferrer">vLLM 图 2</a> 拟合的相邻两个输出 token 之间的时间，不含首字等待。</p>
  </figure>;
}

function QuantizationComparison({ selection, change }: GuideProps) {
  const { tokens: inputTokens } = selection;
  const { size, series, interval, saved } = lengthEstimate(inputTokens);
  const setInputTokens = (tokens: number) => change({ tokens }, "kv-size-latency");
  const length = inputTokens.toLocaleString("zh-CN");
  return <>
    <div className="kv-size-picker" data-selection-ignore="true">
      <label className="kv-size-control">
        <span>摘要输入长度 <strong>{length} tokens</strong></span>
        <input type="range" min={minInputTokens} max={maxInputTokens} step={inputSizes.step} value={inputTokens}
          aria-label="摘要输入长度" aria-valuetext={`${length} 个输入 token`}
          onChange={event => setInputTokens(Number(event.target.value))} />
      </label>
      <div className="kv-size-presets" role="group" aria-label="示例输入长度">
        {inputExamples.map(({ label, tokens }) => <button key={tokens} type="button" aria-pressed={inputTokens === tokens}
          onClick={() => setInputTokens(tokens)}>{label} · {tokens / 1000}K</button>)}
      </div>
      <div className="kv-size-delta" role="status" aria-atomic="true">
        <span>K/V 估算 <strong>少占 {saved}</strong></span>
        <span>间隔拟合 <strong>{interval}</strong></span>
      </div>
      <KvShareLink to={guideLink(selection, "kv-size-latency")} label="复制长度对照" />
    </div>
    <div className="kv-compare-grid">
      <CacheSizeFigure {...size} />
      <DecodeLatencyFigure series={series} selectedX={plotX(inputTokens)} />
    </div>
  </>;
}

const scenarios = (selection: GuideSelection) => [
  ["长文放不进显存", "估算缓存大小", guideLink(selection, "kv-size-latency")],
  ["首字等得久", "查排队与读入耗时", analysisLink("serving-benefit") + "#kv-serving-metrics-title"],
  ["越写越慢", "看每步如何读缓存", guideLink(selection, cacheReadingId)],
  ["吞吐提高，整批却更慢", "核对实际输出量", analysisLink("serving-benefit") + "#kv-benefit-cases"],
  ["压缩后仍放不下全文", "比较保留数量和位宽", analysisLink("budget-tradeoff") + "#kv-budget-16"],
  ["长文里找错了信息", "检查不同长度的质量", analysisLink("model-quality")],
  ["换到昇腾没有提速", "按平台和目标排查", analysisLink("serving-benefit") + "#kv-ascend-diagnosis"],
];

const relatedTopics = [
  ["sparse-kv", "稀疏 KV", "量化让每个数占得更少。能否再减少每一步需要读取的位置？"],
  ["kv-eviction", "KV 缓存驱逐", "容量增加后仍放不下新请求时，哪些页能腾出来？"],
  ["kv-reuse", "KV 复用", "下一个请求前缀相同，能否复用压缩过的历史和系数？"],
  ["pd-disaggregation", "PD 分离", "缓存跨设备交接时，少传的数据能否抵消转换和等待？"],
  ["aclgraph", "图重放", "缓存的地址或缩放系数变化后，捕获的计算还能复用吗？"],
  ["speculative-decoding", "推测解码", "一次验证多个候选时，读取历史与转换数据的代价怎样变？"],
  ["slo-inference-execution", "面向 SLO 的推理执行优化", "能同时服务更多人时，有多少人仍能按时收到答复？"],
];

function KvQuantizationGuide({ selection, change }: GuideProps) {
  const { hash } = useLocation();
  return <article className="kv-quant-guide" aria-label="KV Cache 量化导引">
    <div className="kv-start">
      <details className="kv-scenarios">
        <summary>按现象找答案</summary>
        <nav className="kv-reading-grid" aria-label="按现象找答案">
          {scenarios(selection).map(([symptom, next, to]) => <TopicReadingLink key={symptom} to={to}>
            <strong>{symptom}</strong><span>{next} →</span>
          </TopicReadingLink>)}
        </nav>
      </details>
      <div className="kv-guide-actions">
        <Link className="kv-search-link" to={path + "?view=analysis&panel=materials"}>查论文、PR 与实验</Link>
        <KvShareLink to={guideLink(selection, hash.slice(1))} label="复制当前演示" />
      </div>
    </div>
    <KvGuideNav selection={selection} />
    <section aria-labelledby="kv-cache-purpose">
      <h2 id="kv-cache-purpose" tabIndex={-1}>写摘要时，为什么要存 K 和 V？</h2>
      <p>模型把长文切成小段，每段叫一个 token。写摘要时，它要反复查找前文。每个位置都缓存两组数，<strong>键（K）用来找位置，值（V）用来取信息。</strong>这两组数合起来就是 KV 缓存。</p>
      <p>文章越长，缓存越大。<strong>KV 量化</strong>让每个数占更少的位，代价是读回来时可能有误差。省下的空间很容易估算，生成速度还取决于读取和计算各花多长时间。</p>
      <LengthExamples selection={selection} />
      <p>比如要写出会议时间，模型用当前的查询（Q）和各位置的 K 匹配，再按匹配程度汇总 V。生成下一个 token 时，前面算过的 K 和 V 还能继续用。</p>
      <figure className="kv-quant-figure">
        <figcaption>从输入文档到逐 token 生成</figcaption>
        <ol className="kv-quant-flow">
          <li><strong>Prefill 写入</strong><span>读完输入，缓存每层的历史 K 和 V</span></li>
          <li><strong>Decode 读取</strong><span>新 Q 与历史 K 算注意力分数，用分数加权历史 V</span></li>
          <li><strong>追加新 K/V</strong><span>把本轮处理位置的 K/V 留给下一轮，缓存随上下文增长</span></li>
        </ol>
      </figure>
    </section>
    <section aria-labelledby="kv-quantize-value">
      <h2 id="kv-quantize-value" tabIndex={-1}>一个小数怎样放进 4 位缓存？</h2>
      <p>假设要把 0.2、0.3、0.5 和 8.0 存进缓存。我们给它们选一把共用的尺子，把每个数舍入到最近的刻度。每个数只存 4 位的刻度编号，整组再存一份刻度间距。读回来时，用编号乘以间距，就能得到原值的近似值。</p>
      <KvQuantizationExample selection={selection} change={change} />
      <p>共用一把尺子的数叫作一组，刻度间距叫作缩放系数。组越小，通常越容易照顾到小数值，也需要存下更多系数。<Link to={analysisLink("quantization-granularity")}>看 K 和 V 分别怎样分组</Link></p>
      <KvCalibration selection={selection} change={change} />
      <KvAttentionError mode={selection.mode} change={change} />
    </section>
    <section aria-labelledby="kv-size-latency">
      <h2 id="kv-size-latency" tabIndex={-1}>缓存减半，生成也会快一倍吗？</h2>
      <p>用单张 H100 写一份摘要，把 K/V 从 16 位浮点数（BF16）换成 8 位（FP8）。拖动输入长度，看缓存大小和相邻两个输出 token 的间隔（ITL）各变多少。</p>
      <QuantizationComparison selection={selection} change={change} />
      <p>短文也能省一半 K/V 空间，但生成间隔可能略长。输入越长，每步要读的历史越多，FP8 的间隔增长较慢。要判断整份摘要多久写完，还得看首字等待（TTFT）和实际输出长度。</p>
      <div className="kv-quant-links">
        <TopicReadingLink to={guideLink({ ...selection, platform: "NVIDIA H100", load: "并发 8", opened: ["h100-llama-c8"] }, "kv-platforms")}>
          看 H100 并发 8、输入约 20K 的实测
        </TopicReadingLink>
        <Link to={analysisLink("serving-benefit")}>进入「服务收益」</Link>
        <TopicCardLink to={analysisLink("serving-benefit", "pr-hust-693")}>看双卡昇腾的答题与时延对照</TopicCardLink>
        <a href={kvFp8Benchmark.url} target="_blank" rel="noreferrer">查看 vLLM 原图与实验条件</a>
      </div>
      <KvPageBudget selection={selection} change={change} />
    </section>
    <section aria-labelledby={cacheReadingId}>
      <h2 id={cacheReadingId} tabIndex={-1}>缓存变小以后，模型怎么算出下一个 token？</h2>
      <p>写摘要时，模型用当前的查询 Q 和前文各个位置的键 K 作比较，判断该关注哪些位置，再按关注程度汇总这些位置的值 V。假设这一步需要查三页历史。</p>
      <p>三页都用 4 位保存。读出来后，可以先把数值还原成近似的浮点数再乘，这一步叫<strong>反量化</strong>。也可以让支持相应格式的算子直接做低精度乘法。切换路径，看看中间多了什么。</p>
      <KvAttentionReplay selection={selection} change={change} />
      <div className="kv-quant-links">
        <Link to={analysisLink("quantization-granularity")}>K 和 V 怎么分组</Link>
        <Link to={analysisLink("paged-layout")}>量化缓存怎么分页</Link>
        <Link to={analysisLink("attention-consumption")}>不同后端怎么计算</Link>
      </div>
    </section>
    <KvMethodComparison selection={selection} change={change} />
    <KvPlatformComparison selection={selection} change={change} />
    <section aria-labelledby="kv-related">
      <h2 id="kv-related" tabIndex={-1}>沿着这个问题继续读</h2>
      <nav className="kv-reading-grid" aria-label="相邻专题">
        {relatedTopics.map(([slug, name, question]) => <Link key={slug} to={"/topics/" + slug}>
          <strong>{name} →</strong><span>{question}</span>
        </Link>)}
      </nav>
    </section>
  </article>;
}

type PendingGuideSelection = { location: string; selection: GuideSelection; destinations: string[] };

// A burst can produce several replacements before HashRouter renders any of them.
// Acknowledge older replacements without discarding the newer controls. A POP or
// an unrelated navigation always restores the selection from the URL instead.
function reconcileGuideSelection(pending: PendingGuideSelection | undefined, location: string, destination: string, action: string) {
  if (!pending || pending.location === location) return pending;
  const acknowledged = action === "REPLACE" ? pending.destinations.lastIndexOf(destination) : -1;
  if (acknowledged < 0 || acknowledged === pending.destinations.length - 1) return undefined;
  return { ...pending, location, destinations: pending.destinations.slice(acknowledged + 1) };
}

export default function KvQuantizationTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const destination = createPath(location);
  const locationId = location.key + ":" + destination;
  const [pendingSelection, setPendingSelection] = useState<PendingGuideSelection>();
  const pendingSelectionRef = useRef<PendingGuideSelection | undefined>(undefined);
  const pending = reconcileGuideSelection(pendingSelection, locationId, destination, navigationType);
  const { section, problemId, cardId, normalizedParams } = resolveAclGraphSearch(query, kvQuantizationProblems);
  const urlSelection = readGuideSelection(query);
  const selection = pending?.selection ?? urlSelection;
  const editing = useRef(false);
  useEffect(() => {
    pendingSelectionRef.current = reconcileGuideSelection(pendingSelectionRef.current, locationId, destination, navigationType);
    setPendingSelection(value => reconcileGuideSelection(value, locationId, destination, navigationType));
  }, [locationId, destination, navigationType]);
  if (section === "guide") {
    // Canonicalization follows the actual URL, not the optimistic controls.
    guideParams(urlSelection).forEach((value, name) => normalizedParams.append(name, value));
  } else if (normalizedParams.has("panel") && query.get("kind") === "experiment") {
    normalizedParams.set("kind", "experiment");
  } else if (problemId === "serving-benefit" && !cardId && !normalizedParams.has("panel")) {
    const id = query.get("case");
    const selected = location.hash === "#kv-qfa" ? qfaCase(id)
      : /^#kv-a3-(output|ttft|tpot)$/.test(location.hash) ? a3Case(id) : undefined;
    if (selected) normalizedParams.set("case", selected.id);
  }
  const canonical = normalizedParams.toString();
  const change: ChangeSelection = (fields, anchor) => {
    const latest = reconcileGuideSelection(pendingSelectionRef.current, locationId, destination, navigationType);
    const base = latest?.selection ?? urlSelection;
    const next = readGuideSelection(guideParams({ ...base, ...fields }));
    const params = new URLSearchParams();
    query.forEach((value, name) => { if (/^utm_/i.test(name)) params.append(name, value); });
    guideParams(next).forEach((value, name) => params.append(name, value));
    const target = { pathname: location.pathname, search: "?" + params.toString(), hash: "#" + anchor };
    const updated = { location: locationId, selection: next, destinations: [...(latest?.destinations ?? []), createPath(target)] };
    pendingSelectionRef.current = updated;
    setPendingSelection(updated);
    // Keep the control under the pointer while updating the shareable URL.
    editing.current = true;
    navigate({ search: params.toString(), hash: "#" + anchor }, { replace: true, state: location.state, preventScrollReset: true });
  };
  const restoreReading = useReadingReturn();
  const fragment = location.hash.slice(1);
  const focusId = fragment === "kv-platforms" && selection.opened.length === 1
    ? "kv-" + selection.opened[0] : fragment;
  useEffect(() => {
    if (editing.current || pending || (navigationType === "REPLACE" && pendingSelection?.destinations.includes(destination))) {
      editing.current = false;
      return;
    }
    if (restoreReading(location, cardId) || cardId) return;
    if (query.has("panel")) {
      // A preset or recovery link disappears when its results arrive. Move
      // focus on a deliberate jump, never while typing or going Back.
      if (navigationType === "PUSH" && query.get("kind") === "experiment" && location.state?.fromTopicReading) {
        const results = document.querySelector<HTMLElement>(".kv-topic .acl-experiment-results summary");
        results?.focus({ preventScroll: true });
        results?.scrollIntoView({ block: "start", behavior: "instant" });
      }
      return;
    }
    const target = focusId.startsWith("kv-") && document.getElementById(focusId);
    if (target) {
      if (target instanceof HTMLDetailsElement && (focusId === hbmAnchor || focusId === qualityPairId)) target.open = true;
      const heading = target.matches("details") ? target.querySelector("summary") ?? target : target;
      const metricRow = heading.matches(".kv-h100-service tr");
      const reveal = () => heading.scrollIntoView({ block: metricRow ? "center" : "start" });
      heading.focus({ preventScroll: true });
      // On history traversal a browser can restore the old scroll position after
      // focus has landed on the linked row, e.g. after copying below the table.
      if (metricRow && navigationType === "POP") {
        const frame = requestAnimationFrame(() => { if (document.activeElement === heading) reveal(); });
        return () => cancelAnimationFrame(frame);
      }
      reveal();
    } else if (!problemId) {
      window.scrollTo(0, 0);
    }
  }, [location.key, focusId, problemId, cardId, query, navigationType]);
  useEffect(() => {
    if (canonical !== query.toString()) navigate({ search: canonical, hash: location.hash }, { replace: true, state: location.state });
  }, [canonical, query, navigate, location.hash, location.state]);

  return <TopicDetailLayout relatedMods={relatedMods}
    className="kv-topic"
    title={topic.title}
    subtitle="把缓存里的数从 16 位缩到 8 位，写长文摘要能省多少显存、快多少？"
    navLabel="KV Cache 量化专题分区"
    sections={sections.map(({ id, label, search }) => ({
      label,
      to: { pathname: path, search },
      current: section === id ? "page" : undefined,
    }))}
  >
    {section === "guide" ? <KvQuantizationGuide selection={selection} change={change} /> : <AclGraphAnalysis problems={kvQuantizationProblems} paginateProblems browseAllMaterials keepReadingHistory searchExperiments={findExperiments} materialMatcher={kvMatcher} copy={{
      title: "从量化误差到服务表现",
      background: "背景与场景",
      progress: "现有工作与进展",
      opportunity: "研究机会",
      showStepTags: false,
    }} renderProblemIntro={problem => problem.id === "paged-layout" ? <KvPageLifecycleFigure /> : null}
      renderProgressLinks={problem => <Link className="kv-review-jump" to={analysisLink(problem.id) + "#" + reviewAnchor(problem.id)}>
        对照 {problem.papers.length + problem.prs.length} 份材料和原文 <ArrowDown size={14} aria-hidden="true" />
      </Link>}
      opportunityNavigation={opportunityNavigation} renderRelatedEvidence={RelatedEvidence}
      renderExperimentScope={experimentScope} renderExperimentRecovery={experimentRecovery} />}
  </TopicDetailLayout>;
}
