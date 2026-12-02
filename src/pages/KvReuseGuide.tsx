import { useState } from "react";
import { Link } from "react-router-dom";
import { KV_PATH, KV_PROBLEMS, kvAnalysisLink } from "./kv-reuse";
import KvRouteFigure from "./KvRouteFigure";
import { ArrowRight, BookOpen, Boxes, Layers3, Network, GitBranch } from "lucide-react";
import { RecoveryFigure, CausalFigure } from "./KvGuideFigures";
import "./kv-reuse.css";
import "./KvGuideFigures.css";

const chapters = [
  { id: "kv-guide-input", label: "重复的计算", icon: BookOpen },
  { id: "kv-guide-prefix", label: "匹配前缀", icon: Boxes },
  { id: "kv-guide-state", label: "恢复状态", icon: Layers3 },
  { id: "kv-guide-placement", label: "选择副本与存储", icon: Network },
  { id: "kv-guide-context", label: "改变前文", icon: GitBranch },
];

function jumpToChapter(id: string) {
  const section = document.getElementById(id);
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: "start" });
}

const blockSize = 4;
const firstRequest = Array.from("ABCDEFGHIJKL");
const fragmentPaths = [
  ["完整重算", "计算 A", "计算 D", "计算 C", "提供任务质量和延迟的参照。"],
  ["精确前缀", "复用 A", "计算 D", "计算 C", "A 需满足块边界与驻留条件。"],
  ["直接拼接", "复用 A", "计算 D", "沿用旧 C", "C 仍带有 B 的上下文，需评估质量损失。"],
  ["选择性修复", "复用 A", "计算 D", "部分重算 C", "记录重算比例、输出质量和首 token 延迟。"],
];

function PrefixFigure() {
  const [common, setCommon] = useState(10);
  const [available, setAvailable] = useState(true);
  const reused = available ? Math.floor(common / blockSize) * blockSize : 0;
  const secondRequest = firstRequest.map((token, i) => i < common ? token : token.toLowerCase());
  return <figure className="kv-figure">
    <figcaption>两次请求如何映射到物理块</figcaption>
    <div className="kv-controls">
      <label>相同前缀长度 <output>{common}</output>
        <input aria-label="相同前缀长度" type="range" min="0" max="11" value={common}
          onChange={event => setCommon(Number(event.target.value))} /></label>
      <label><input type="checkbox" checked={available} onChange={event => setAvailable(event.target.checked)} /> 旧块仍驻留且共享域相同</label>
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
    <small>教学设定：普通稠密因果模型、顺序输入、块长 4。字母代表 token，大小写表示不同 token；第二个请求至少有一个不同的尾部 token。</small>
  </figure>;
}

export default function KvReuseGuide() {
  return <article className="kv-guide">
    <nav className="kv-guide-nav" aria-label="导引章节">{chapters.map(({ id, label, icon: Icon }) =>
      <button type="button" key={id} onClick={() => jumpToChapter(id)}>
        <Icon size={15} aria-hidden="true" />{label}
      </button>)}</nav>
    <section id="kv-guide-input" tabIndex={-1} aria-labelledby="kv-input-title">
      <h2 id="kv-input-title">同一份手册，模型为什么要读两遍？</h2>
      <p>两位用户提交同一份手册，一位问保修期，另一位问退换流程。对因果语言模型而言，手册里的 token 看不到后面的提问。在相同模型与输入配置下，处理这段公共前文时，每层注意力需要的键（Key）和值（Value）都可以沿用。把第一次请求算好的 KV 留给第二次请求，就是跨请求精确前缀复用。</p>
      <figure className="kv-figure"><figcaption>从收到手册到给出第一个回答 token</figcaption>
        <div className="kv-sequence"><strong>请求一</strong><span>计算手册的 KV</span><span>计算保修问题</span><b>首 token</b></div>
        <div className="kv-sequence"><strong>请求二</strong><span className="kv-saved">引用手册的 KV</span><span>计算退换问题</span><b>首 token</b></div>
        <small>每一行从左到右表示一次请求。示意假设手册末端恰为完整块边界，且缓存仍驻留。框宽表示处理顺序，实际耗时取决于模型与负载。</small>
      </figure>
      <p>第一次回答前，模型要先处理输入（prefill）。模型生成答案时，每次解码（decode）还会读取本次请求的历史 KV。跨请求复用省去的是第二次 prefill 中重复的那部分，因此可以先比较从请求到达到输出首个 token 的时间（TTFT）。</p>
    </section>
    <section id="kv-guide-prefix" tabIndex={-1} aria-labelledby="kv-prefix-title">
      <h2 id="kv-prefix-title">十个 token 相同，为什么可能只跳过八个？</h2>
      <p>vLLM 按块管理 KV。完整块的身份由父块、块内 token 以及适用的附加信息共同确定，例如适配器、多模态输入或隔离盐值。服务从输入开头查找连续可用的块，遇到分叉或缺失就停下。试着改变相同 token 的数量，观察实际命中何时跳到下一个整块。</p>
      <PrefixFigure />
      <p>命中时，新请求引用已有物理块。旧请求结束后会释放自己的引用，空闲块在被回收前仍可能再次命中。图中刻意保留了不同的尾部；若整段输入完全相同，还需考虑引擎如何取得预测下一个 token 所需的 logits。</p>
      <p className="kv-reading"><a href="https://docs.vllm.ai/en/stable/design/prefix_caching/">vLLM 块键与缓存生命周期</a> · <Link to={kvAnalysisLink("q1")}>查看查询与共享读取的证据</Link></p>
    </section>
    <section id="kv-guide-state" tabIndex={-1} aria-labelledby="kv-state-title">
      <h2 id="kv-state-title">块查到了，模型一定能从这里接着算吗？</h2>
      <p>稠密注意力层按位置保留 KV；混合模型中的循环层还需要对应时刻的内部状态。若只在少数位置保存循环状态，服务要找到各层都能恢复的最近位置。</p>
      <RecoveryFigure />
      <p>当多个请求争用显存，优先处理快要失去热前缀的请求可能节省下一次重算；它也可能延长其他请求的排队时间。缓存管理器决定先回收哪个块，接纳策略决定先运行谁，两种机制需要分别比较。</p>
      <figure className="kv-figure"><figcaption>接纳顺序如何改变重算次数</figcaption>
        <div className="kv-sequence"><strong>Y 先运行</strong><span>原有热块 X</span><span>算 Y，淘汰 X</span><b>重算 X</b></div>
        <div className="kv-sequence"><strong>X 先运行</strong><span className="kv-saved">命中热块 X</span><span>Y 等待后运行</span><b>只需算 Y</b></div>
        <small>教学设定：两个已到达的请求串行执行，各有一个不同的等长可缓存前缀，缓存容量只能容纳其中一个。真实服务还需评估持续到达时冷请求的等待分布。</small>
      </figure>
    </section>
    <section id="kv-guide-placement" tabIndex={-1} aria-labelledby="kv-placement-title">
      <h2 id="kv-placement-title">数据留在别处，移动请求还是移动 KV？</h2>
      <p>多实例描述由谁执行请求，外部缓存描述 KV 存在哪里。一个空闲副本既可以从同机 CPU 池取回另一副本发布的块，也可以跨网络读取远端块。切换下图，观察哪条边上流动的是请求，哪条边上流动的是 KV。</p>
      <KvRouteFigure />
      <p>以无重叠的简化模型估算，回载时间等于固定开销加上 KV 字节数除以有效带宽。假设重算需 80 ms、KV 大小为 256 MiB、固定开销为 5 ms，有效带宽为 4 GiB/s 时回载需 67.5 ms；降到 2 GiB/s 时则需 130 ms。运行时传输与计算可以重叠，实测还应计入排队和设备就绪时间。</p>
    </section>
    <section id="kv-guide-context" tabIndex={-1} aria-labelledby="kv-context-title">
      <h2 id="kv-context-title">A+B+C 换成 A+D+C，还能复用 C 吗？</h2>
      <p>检索系统经常把同一份文档放进不同的请求。设两个请求的公共指令为 A，末尾文档都是 C，中间检索到的材料却从 B 换成 D。精确前缀可以延伸到 A 的末端；如果还想沿用 C，就需要考察 C 与前文的依赖。</p>
      <CausalFigure />
      <figure className="kv-figure"><figcaption>同一个新请求的四种处理方式</figcaption>
        <div className="kv-fragments">{fragmentPaths.map(([name, a, d, c, note]) =>
          <div key={name}><strong>{name}</strong><span>{a}</span><span>{d}</span><span className={name === "选择性修复" ? "kv-repaired" : name === "直接拼接" ? "kv-old-context" : undefined}>{c}</span><small>{note}</small></div>)}</div>
      </figure>
      <p>CacheBlend 利用层间 KV 偏差选择要重算的 token；Cache-Craft 估计缓存片段对旧上下文的依赖，再选择修复位置。两者都需要用同一问答任务检验修复后保留了多少质量，以及用户要等多久才能收到首 token。<Link to={kvAnalysisLink("q6")}>阅读两篇论文及工程对照</Link></p>
    </section>
    <section className="kv-bridge" aria-labelledby="kv-bridge-title">
      <p className="kv-step">从导引进入专题剖析</p>
      <h2 id="kv-bridge-title">当同一段上下文进入真实服务</h2>
      <p>第二位用户能否少等一会儿，取决于服务在哪个位置接续计算。单实例先看块是否相同、各层能否恢复，以及轮到请求时块是否还在。增加副本和外部缓存后，还要决定把请求送到哪里、为取回 KV 等多久。若变化发生在文档中间，就要同时检验回答质量。</p>
      <p>以下六个问题按这些服务决策组织。混合模型的状态恢复和 RAG 文档修复各有适用场景。论文给出对照实验，社区 PR 展示具体实现与测量条件。</p>
      <nav className="kv-question-links" aria-label="按问题阅读证据">{KV_PROBLEMS.map(p => <Link to={kvAnalysisLink(p.id)} key={p.id}>Q{p.index} · {p.shortTitle}</Link>)}</nav>
      <p><Link to={KV_PATH + "?view=analysis&part=group-mods"}>查看相关组内 MOD 与验证记录</Link></p>
      <Link className="kv-enter" to={kvAnalysisLink("q1")}>进入专题剖析 <ArrowRight size={18} aria-hidden="true" /></Link>
    </section>
  </article>;
}
