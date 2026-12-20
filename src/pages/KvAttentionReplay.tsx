import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from "lucide-react";
import { guideLink, replaySteps, type ChangeSelection, type GuideSelection } from "./kv-experiments";
import { analysisLink, bitdecodingPdf } from "./kv-quantization-data";
import { vectorLoads, vectorRate } from "./kv-vector-loads";
import TopicCardLink from "./TopicCardLink";
import KvShareLink from "./KvShareLink";
import "./kv-replay.css";

export const cacheReadingId = "kv-cache-reading";
export const vectorReadingId = "kv-vector-loads";
const transformersCache = "https://github.com/huggingface/transformers/blob/a22a4378d97d06b7a1d9abad6e0086d30fdea199/src/transformers/cache_utils.py#L704-L710";
const paths = {
  restore: {
    name: "整段还原", work: "三页浮点副本", compute: "浮点乘法",
    frames: [
      "先读三页压缩数据和缩放系数。原页还要留给下一个 token。",
      "把三页都还原成 16 位浮点数，在显存里写一份完整副本。",
      "再从显存读回副本。先用 K 算相关性，再用权重汇总 V。",
      "本轮结束，整份浮点副本可以释放。下次仍可能要重新还原。",
    ],
    cost: "整份副本占 1,536 KiB，额外写一次再读一次，共 3,072 KiB。",
    qk: "Q 和还原后的 K 用 FP16 相乘。", pv: "P 和还原后的 V 用 FP16 相乘。",
    evidence: "Transformers v4.49 的 QuantizedCache.update 会还原该层已量化的历史，再与保留段、新数据拼接。这里只对照还原范围，源码没有规定本图的三页布局和乘法精度。",
    source: "查看整段还原与拼接代码", url: transformersCache,
  },
  tile: {
    name: "分块还原", work: "一小块浮点数", compute: "分块浮点乘法",
    frames: [
      "先从第 1 页取一小块和对应的系数。页是存储单位，计算块可以更小。",
      "在算子内部把这一小块还原成 16 位浮点数，其余数据暂不展开。",
      "用这块 K 计算相关性，用这块 V 更新汇总结果。小块算完就能复用空间。",
      "释放这一小块，继续处理余下各块，最后合并结果。三页低比特缓存仍保留。",
    ],
    cost: "省去三页浮点副本的整份写回和读回。每块仍需转换和片上空间，重读时还可能重复转换。",
    qk: "先还原当前块的 K，再与 Q 做 FP16 乘法。", pv: "先还原当前块的 V，再与 P 做 FP16 乘法，合并时校正各块权重。",
    evidence: "BitDecoding 在 Ampere 上把一块的矩阵乘与下一块的反量化重叠。Hopper 版本把还原的 FP16 数据放入共享内存供矩阵指令使用。能重叠多少取决于分块和调度。",
    source: "查看 BitDecoding 第 V 节", url: bitdecodingPdf + "#page=8",
  },
  multiply: {
    name: "低精度乘法", work: "低精度输入与刻度", compute: "低精度乘法",
    frames: [
      "取第 1 页的一块数据。先核对数值格式、打包顺序和缩放系数能否直接交给矩阵指令。",
      "准备与 K 相乘的 Q。算出权重以后，还需要把权重转换成能与 V 相乘的格式。",
      "假设两次乘法都支持所选的 4 位格式，就能直接用压缩的 K 和 V。累加精度由算子决定。",
      "复用输入准备区，继续下一块。省去 K、V 的显式还原，准备其他输入和系数仍有成本。",
    ],
    cost: "只在格式匹配的步骤省去还原。Q 和注意力权重的转换、缩放与累加仍需单独核对。",
    qk: "假设 Q、K 均为算子支持的 FP4 格式，使用配套的分块刻度。", pv: "若 P、V 也能用 FP4，可继续低精度乘法。若只支持前一步，仍可能要还原 V。",
    evidence: "BitDecoding 第 V-D 节介绍了 Blackwell 上的 MXFP4 和 NVFP4 指令路径。图 8 的曲线标注为 MXFP4，不能据此认定所有后端的两步都用 FP4，也不能推断昇腾 INT8 的执行路径。",
    source: "查看 BitDecoding 图 8 的 MXFP4 对照", url: bitdecodingPdf + "#page=9",
  },
} as const;

type Path = GuideSelection["path"];
const choices = Object.keys(paths) as Path[];
const last = replaySteps.length;

function PathDetails({ path }: { path: Path }) {
  return <details className="kv-attention-details kv-path-details">
    <summary>核对两次乘法、字节数和实现依据</summary>
    <p>用查询 Q 与各位置的 K 做点积（QK），把分数通过 softmax 归一化成权重 P，再用 P 对 V 做加权求和（PV）。示例只指定乘法输入，不指定累加或输出精度。</p>
    {choices.map(id => <dl key={id} hidden={id !== path}>
      <div><dt>QK · 找相关位置</dt><dd>{paths[id].qk}</dd></div>
      <div><dt>PV · 汇总内容</dt><dd>{paths[id].pv}</dd></div>
    </dl>)}
    <p><strong>单层示例。</strong>3 页 × 128 个位置 × 8 个 KV 头 × 每头 128 维 × K、V 两份，共 786,432 个数。每个数占 4 位时共 384 KiB，换成 16 位共 1,536 KiB。只算有效数据，不含刻度、索引、对齐和算子工作区。</p>
    {choices.map(id => <p key={id} hidden={id !== path}><strong>{paths[id].name}的实现依据。</strong>
      {paths[id].evidence} <a href={paths[id].url} target="_blank" rel="noreferrer">{paths[id].source}</a>
    </p>)}
    <p>三种路径使用同一份历史，实际编码可以不同。逻辑读写量不能代替显存总线流量或服务计时。遇到不支持的格式，先检查是否改走浮点路径或直接报错。未取得算子记录时，实际路径仍待确认。</p>
  </details>;
}

function VectorLoads({ active }: { active: boolean }) {
  return <section id={vectorReadingId} className="kv-loads" hidden={!active} tabIndex={-1} aria-labelledby="kv-loads-title">
    <h3 id="kv-loads-title">同样读 8 字节，为什么能用更少的指令？</h3>
    <p>把上面的 4 位演示换成一个真实的 INT8 例子。头维度为 128、地址满足对齐要求时，Triton 原来每次读 1 字节，优化后一次能读 K 的 8 字节或 V 的 4 字节。下图每格 1 字节，每个框代表一条加载指令。</p>
    <div className="kv-load-diagram" aria-hidden="true">
      {([["原来", 1], ["现在读 K", 8], ["现在读 V", 4]] as const).map(([name, width]) => <div key={name}>
        <span>{name}</span>
        <div>{Array.from({ length: 8 / width }, (_, i) => <span key={i}>
          {Array.from({ length: width }, (_, j) => <i key={j} />)}
        </span>)}</div>
        <strong>{8 / width} 条</strong>
      </div>)}
    </div>
    <p>读完同样的 8 字节，从 8 条指令减到读 K 用 1 条、读 V 用 2 条。页大小、布局和缓存占用都没变，不能按指令数推算显存流量。</p>
    <p><strong>总 token 吞吐 {vectorRate}。</strong>单张 A100 跑 Qwen3-14B，两版都用按 token 和头量化的 INT8。每条输入 8,192 个 token，只输出 1 个。作者将输入和输出合计，每版取两轮均值。这组数据只比较读取实现，无法回答从 BF16 换成 INT8 能快多少。</p>
    <div className="kv-quant-links">
      <TopicCardLink to={analysisLink("quantization-granularity", "pr-vllm-38378")}>写入时怎样保存刻度？</TopicCardLink>
      <TopicCardLink to={analysisLink("attention-consumption", vectorLoads.id)}>看 #69170 的读取实现和测试版本</TopicCardLink>
    </div>
  </section>;
}

export default function KvAttentionReplay({ selection, change }: { selection: GuideSelection; change: ChangeSelection }) {
  const { path, step } = selection;
  const route = paths[path];
  const [playing, setPlaying] = useState(false);
  const seek = (next: number, nextPath = path) => {
    setPlaying(false);
    change({ step: next, path: nextPath }, cacheReadingId);
  };
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (step + 1 >= last) setPlaying(false);
      change({ step: step + 1 }, cacheReadingId);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [change, playing, step]);

  return <figure className="kv-quant-figure kv-attention-figure"
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPlaying(false); }}>
    <figcaption>同一份历史 KV，三种用法</figcaption>
    <div className="kv-size-presets" role="group" aria-label="选择注意力计算路径">
      {choices.map(id => <button type="button" key={id} aria-pressed={id === path}
        onClick={() => seek(step, id)}>{paths[id].name}</button>)}
    </div>
    <div className="kv-quant-replay" data-selection-ignore="true">
      <div className="kv-replay-steps" role="group" aria-label="定位回放步骤">
        {replaySteps.map((name, i) => <button key={name} type="button" aria-current={step === i + 1 ? "step" : undefined}
          onClick={() => seek(i + 1)}>{i + 1} {name}</button>)}
      </div>
      <div className="kv-replay-diagram" aria-hidden="true">
        <div data-active={step === 1}>
          <strong>显存 · 4 位历史</strong>
          <div className="kv-replay-pages">
            {[1, 2, 3].map(page => <span key={page} data-read={step !== last && (page === 1 || path === "restore")}>页 {page}</span>)}
          </div>
        </div>
        <div data-active={step === 2 || step === last}>
          <strong>{path === "restore" ? "显存临时区" : "算子内部"}</strong>
          <span>{step === 1 ? "等待准备" : step === last ? "空间可复用" : route.work}</span>
        </div>
        <div data-active={step === 3}>
          <strong>{route.compute}</strong>
          <span>{step < 3 ? "等待输入" : step === 3 ? "找位置 → 汇总" : path === "restore" ? "本轮完成" : "继续下一块"}</span>
        </div>
      </div>
      <div className="kv-replay-controls">
        <button type="button" disabled={step === 1} onClick={() => seek(step - 1)} aria-label="上一步"><ChevronLeft /></button>
        <button type="button" onClick={() => {
          if (step === last) change({ step: 1 }, cacheReadingId);
          setPlaying(!playing);
        }}>{playing ? <Pause /> : <Play />}{playing ? "暂停" : step === last ? "重播" : "播放"}</button>
        <button type="button" disabled={step === last} onClick={() => seek(step + 1)} aria-label="下一步"><ChevronRight /></button>
        <button type="button" onClick={() => seek(1)} aria-label="回到第一步"><RotateCcw /></button>
      </div>
      <p role="status" aria-atomic="true"><strong>{route.name} · 第 {step} 步</strong>　{route.frames[step - 1]}</p>
    </div>
    {/* Keep each path's selectable text at a stable position in the public archive. */}
    {choices.map(id => <p key={id} hidden={id !== path}><strong>{paths[id].name}的逻辑开销</strong>　{paths[id].cost}</p>)}
    <VectorLoads active={path === "tile"} />
    <PathDetails path={path} />
    <KvShareLink to={guideLink(selection, cacheReadingId)} label="复制这一步" />
  </figure>;
}
