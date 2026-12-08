import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, BookOpen } from "lucide-react";
import { KV_PATH } from "./kv-reuse";
import "./kv-reuse.css";

const blockSize = 4;
const firstRequest = Array.from("ABCDEFGHIJKL");
const steps = [
  { id: "kv-guide-input", label: "读写 KV" },
  { id: "kv-guide-share", label: "跨请求复用" },
  { id: "kv-guide-prefix", label: "匹配边界" },
  { id: "kv-guide-time", label: "收益与代价" },
];
const exampleTokens = ["保修", "多久", "？", "两", "年", "。"];
const decodeSteps = ["读入提问", "处理「两」", "处理「年」"];

function DecodeTrace() {
  const [step, setStep] = useState(0);
  const processed = 3 + step;
  const alreadyCached = step === 0 ? 0 : processed - 1;
  return <figure className="kv-trace" aria-labelledby="kv-trace-title">
    <figcaption id="kv-trace-title">跟着「保修多久？」走一遍</figcaption>
    <div className="kv-route-options" role="group" aria-label="选择推理步骤">
      {decodeSteps.map((label, index) => <button type="button" key={label} aria-pressed={step === index}
        onClick={() => setStep(index)}>{label}</button>)}
    </div>
    <div aria-live="polite">
      <div className="kv-trace-label">一层注意力中的 KV 缓存</div>
      <div className="kv-trace-cells">{exampleTokens.slice(0, processed).map((token, index) =>
        <div className={index < alreadyCached ? "kv-trace-old" : "kv-trace-new"} key={token}>
          <b>{token}</b><small>{index < alreadyCached ? "已有 K/V" : "写入 K/V"}</small>
        </div>)}</div>
      <p>{step === 0 ? "预填充时，三个输入位置各自产生 K/V。最后一个位置的计算结果用于预测第一个回答 token。"
        : <>本步只为「{exampleTokens[processed - 1]}」计算新的 Q、K、V。它的 Q 与前面 {alreadyCached} 个位置及自身的 K 匹配，再汇总对应的 V。</>}</p>
      <p className="kv-trace-prediction">本步预测 <b>「{exampleTokens[processed]}」</b></p>
    </div>
    <small>按图中片段示意分词和生成结果；每一层都维护自己的缓存。</small>
  </figure>;
}

function SharedManual() {
  const [warm, setWarm] = useState(false);
  return <figure className="kv-manual">
    <figcaption><BookOpen size={18} aria-hidden="true" /> 第二个人发来同一份手册</figcaption>
    <div className="kv-route-options" role="group" aria-label="前一次请求的手册缓存">
      <button type="button" aria-pressed={!warm} onClick={() => setWarm(false)}>缓存已回收</button>
      <button type="button" aria-pressed={warm} onClick={() => setWarm(true)}>缓存仍在本机</button>
    </div>
    <div className="kv-request-line"><b>小林</b><span>计算手册 KV</span><span>处理保修问题</span></div>
    <div className="kv-request-line"><b>小周</b><span className={warm ? "is-reused" : undefined}>{warm ? "读取已有 KV" : "重算手册 KV"}</span><span>处理退货问题</span></div>
    <p aria-live="polite">{warm ? "小周的请求引用手册已有的 KV。计算退货问题时，注意力仍会读取这些 KV，再生成小周自己的回答。" : "手册的 KV 已经释放。小周得等模型重新处理整份手册，再处理退货问题。"}</p>
    <small>假设使用相同的模型、输入配置和共享权限，手册末端正好落在完整缓存块的边界。</small>
  </figure>;
}

function PrefixFigure() {
  const [common, setCommon] = useState(10);
  const [available, setAvailable] = useState(true);
  const reused = available ? Math.floor(common / blockSize) * blockSize : 0;
  const secondRequest = firstRequest.map((token, i) => i < common ? token : token.toLowerCase());
  return <figure className="kv-figure">
    <figcaption>拖动分叉点，看看能跳过几个完整块</figcaption>
    <div className="kv-controls">
      <label>相同前缀长度 <output>{common}</output>
        <input aria-label="相同前缀长度" type="range" min="0" max="11" value={common}
          onChange={event => setCommon(Number(event.target.value))} /></label>
      <label><input type="checkbox" checked={available} onChange={event => setAvailable(event.target.checked)} /> 旧块仍在显存</label>
    </div>
    {[firstRequest, secondRequest].map((tokens, row) => <div className="kv-token-row" key={row}>
      <strong>{row === 0 ? "初次请求" : "后续请求"}</strong>
      {[0, 1, 2].map(block => {
        const hit = row === 1 && (block + 1) * blockSize <= reused;
        return <div className={"kv-block" + (hit ? " kv-block-hit" : "")} key={block}>
          <code>{tokens.slice(block * blockSize, (block + 1) * blockSize).join(" ")}</code>
          <small>{hit ? "复用块 " + (block + 1) : row === 0 ? "物理块 " + (block + 1) : "新算块"}</small>
        </div>;
      })}
    </div>)}
    <p aria-live="polite">共有 {common} 个相同 token，实际复用 {reused} 个，仍需计算 {firstRequest.length - reused} 个。</p>
    {available && common > reused && <p>余下的 {firstRequest.length - reused} 个中，有 {common - reused} 个也见过，只是它们所在的块已经分叉。</p>}
    <small>教学设定：相同模型与共享域、普通稠密因果模型、顺序输入、块长 4。字母代表 token，大小写表示不同 token；第二个请求至少有一个不同的尾部 token。</small>
  </figure>;
}

function LatencyExample() {
  return <figure className="kv-figure kv-latency">
    <figcaption>同一个退货问题，从收到输入到回答结束</figcaption>
    <p>假设重算手册用 60 ms，处理新提问并得到首个 token 用 20 ms，后续逐步生成用 40 ms。</p>
    <div className="kv-latency-key" aria-hidden="true"><span>重算手册</span><span>处理提问</span><span>后续生成</span></div>
    {[{ label: "冷缓存", prefix: 60 }, { label: "前缀命中", prefix: 0 }].map(({ label, prefix }) =>
      <div className="kv-latency-row" key={label}><b>{label}</b>
        <div><div className="kv-latency-track" aria-hidden="true">
          {prefix > 0 && <i className="kv-latency-prefix" />}<i className="kv-latency-suffix" /><i className="kv-latency-decode" />
        </div><span>首 token {prefix + 20} ms · 回答结束 {prefix + 60} ms</span></div>
      </div>)}
    <small>教学估算，两个请求使用相同设备、输出长度和解码速度，忽略排队与缓存查找开销。两行采用同一时间刻度。</small>
  </figure>;
}

export default function KvReuseGuide() {
  return <article className="kv-guide">
    <nav className="kv-steps" aria-label="核心原理阅读步骤">
      {steps.map(({ id, label }, i) => <button type="button" key={id} onClick={() => {
        const section = document.getElementById(id);
        section?.focus({ preventScroll: true });
        section?.scrollIntoView({ block: "start" });
      }}><span>{i + 1}</span>{label}</button>)}
    </nav>
    <section id="kv-guide-input" className="kv-opening" tabIndex={-1} aria-labelledby="kv-how-title">
      <div className="kv-opening-copy">
        <h2 id="kv-how-title">模型已经读过的文字，<br />生成下一个词时还要算什么？</h2>
        <p>问模型「保修多久？」，它要先读完提问，才能给出「两」；再把「两」接到输入末尾，预测「年」。模型读写文字的基本单位叫 <b>token</b>，可以是一个字、词的一部分或标点。</p>
        <p>在每一层注意力里，当前位置产生一个查询 <b>Q</b>。它用 Q 与可见位置的键 <b>K</b> 匹配，再按匹配程度汇总这些位置的值 <b>V</b>。预测下一个 token 时，新的查询仍会用到前面那些 K 和 V。</p>
        <details className="kv-deeper"><summary>为什么通常只缓存 K 和 V？</summary>
          <p>前一个位置的 Q 已经完成了当时的查询。到了新位置，模型要用这个位置自己的 Q 去查询历史；原来各个位置的 K 和 V 正好是这次查询要读取的两组数据。</p>
        </details>
      </div>
      <DecodeTrace />
      <p className="kv-opening-end"><strong>KV Cache 就是各层为已处理位置留下的键和值。</strong>第一次集中处理输入叫预填充（prefill）。之后逐步生成叫解码（decode）：每步读取已存的 K/V，追加当前 token 的 K/V。历史位置可以省下重复计算，新位置仍要做一次前向计算。</p>
    </section>

    <section className="kv-chapter kv-share-principle" id="kv-guide-share" tabIndex={-1} aria-labelledby="kv-share-title">
      <div><h2 id="kv-share-title">为什么另一个人的请求也能用这份 KV？</h2>
        <p>小林和小周都先贴上同一份产品手册，一个在末尾问保修，另一个问退货。在因果语言模型中，一个位置只能看见自己以及左边的内容。处理手册最后一页时，后面的提问还影响不到它。</p>
        <p>因此，在模型、位置和输入配置相同的条件下，从开头连续相同的那段 token 会产生可沿用的 K/V。若服务保留了手册的完整缓存，就能从两人提问分叉的地方继续计算。这就是<strong>跨请求的精确前缀复用</strong>。</p>
      </div>
      <SharedManual />
    </section>

    <section className="kv-chapter" id="kv-guide-prefix" tabIndex={-1} aria-labelledby="kv-prefix-title">
      <h2 id="kv-prefix-title">有 10 个 token 相同，为什么只跳过 8 个？</h2>
      <p>服务通常把若干连续位置的 K/V 放进一个块，供多个请求引用。下面假设只共享完整块，块长为 4。从左往右寻找共同前缀：前两块都相同，第三块只要有一个位置分叉，这一块就要重新计算。</p>
      <PrefixFigure />
      <p>这也解释了“前缀”的意义：若在手册前插入不同的地区条款，即使后面的手册文字逐字相同，它看到的前文也变了。精确匹配在首次分叉处停止。</p>
    </section>

    <section className="kv-chapter" id="kv-guide-time" tabIndex={-1} aria-labelledby="kv-time-title">
      <h2 id="kv-time-title">用户能早多久看到第一个回答 token？</h2>
      <p>用户发出请求到看到首个 token 的等待叫 TTFT。前缀命中直接减少本次 prefill 的重复工作；处理新提问仍要读取手册的 KV，后面的回答也仍要逐步生成。</p>
      <LatencyExample />
      <p>保存更多前缀需要更多内存。相同开头再次出现、缓存仍可访问时，之前投入的空间才换得回这次节省的计算。实际收益还取决于输入有多长，以及请求在队列里等了多久。</p>
      <p className="kv-further">原理参考　<a href="https://huggingface.co/docs/transformers/main/cache_explanation">注意力与 KV Cache</a> · <a href="https://docs.vllm.ai/en/stable/features/automatic_prefix_caching/">vLLM 的自动前缀缓存</a></p>
    </section>

    <footer className="kv-guide-footer"><p>如果前文换了、缓存被移走，或持有缓存的机器正在排队，这次请求还省得下时间吗？带着这条手册请求，继续看论文和工程实现怎样回答。</p>
      <Link className="kv-enter" to={KV_PATH + "?view=analysis"}>进入专题剖析 <ArrowRight size={16} aria-hidden="true" /></Link>
    </footer>
  </article>;
}
