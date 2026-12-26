import { Activity, AlignLeft, ArrowRight, Calculator, ChevronRight, CodeXml, Files, Image, MessagesSquare, Plus } from "lucide-react";
import { Link } from "react-router-dom";
import data from "virtual:workload-directory";
import stack from "./stack.svg";
import { sourceName, workspacePath as path, pools } from "./navigation";

const scenarios = [
  { name: "长文档问答", source: "LONGBENCH", icon: Files, tone: "blue", pattern: "长输入，短回答", metric: "首 token 延迟", direction: "D03",
    test: "固定问题和输出上限，逐步增加文档长度。比较分块预填充开启前后的首 token 延迟，同时观察并发请求的生成速度。" },
  { name: "多轮对话", source: "LOCOMO", icon: MessagesSquare, tone: "green", pattern: "历史上下文复用", metric: "前缀命中率", direction: "E02",
    test: "保持会话历史和请求顺序一致。对比首次请求与后续轮次的前缀命中率和首 token 延迟。" },
  { name: "数学推理", source: "GSM8K", icon: Calculator, tone: "violet", pattern: "短问题，长推理链", metric: "端到端延迟", direction: "A06",
    test: "保持题目和采样方式不变，调整输出预算。比较延迟时，同时核对答案正确率与提前停止比例。" },
  { name: "代码生成", source: "HUMANEVAL", icon: CodeXml, tone: "amber", pattern: "函数签名与补全", metric: "生成吞吐量", direction: "G01",
    test: "固定函数签名、停止条件和采样参数，比较推测解码开启前后的生成吞吐量，并检查单元测试通过率。" },
  { name: "文本摘要", source: "XSUM", icon: AlignLeft, tone: "blue", pattern: "长文本压缩", metric: "预填充耗时", direction: "D03",
    test: "按文章长度分组，在相同的到达速率下比较输入处理时间。单独检查摘要是否遗漏关键信息。" },
  { name: "图文问答", source: "DOCVQA", icon: Image, tone: "green", pattern: "图像与文字混合", metric: "视觉 token 数", direction: "A05",
    test: "固定原图和问题，调整图像像素预算，比较视觉 token 数与首 token 延迟，同时核对回答质量。" },
].filter(s => data.sources.some(d => d.id === s.source));

export function Overview() {
  const counts = [
    ["instances", "负载配置", data.configurations.length],
    ["library", "数据来源", data.sources.length],
    ["catalog", "优化方向", data.directions.length],
  ] as const;
  return <>
    <div className="wk-hero">
      <div className="wk-art" aria-hidden><img src={stack} alt="" /></div>
      <h1>负载分析</h1>
      <div className="wk-numbers">
        {counts.map(([key, label, count]) => <Link key={key} to={path(key)}>
          <strong>{count.toLocaleString("zh-CN")}</strong><span>{label}<ChevronRight size={14} /></span>
        </Link>)}
      </div>
      <div className="wk-actions">
        <Link className="wk-primary" to={path("recipe")}><Plus size={17} />构造负载</Link>
        <Link className="wk-secondary" to={path("report")}><Activity size={17} />分析流量</Link>
      </div>
    </div>
    <div className="wk-heading"><h2>按场景选择负载</h2><Link to={path("instances")}>全部负载<ArrowRight size={16} /></Link></div>
    <div className="wk-scenarios">
      <div className="wk-columns" aria-hidden><span>场景 / 数据集</span><span>请求特征</span><span>关注指标</span></div>
      {scenarios.map(({ name, source, icon: Icon, tone, pattern, metric }) =>
        <Link className="wk-columns" key={source} to={path("scene/" + source)}
          aria-label={name + " · " + sourceName(source) + "，" + pattern + "，关注" + metric}>
          <span className="wk-scene"><i className={"wk-badge " + tone}><Icon size={20} /></i>
            <span><b>{name}</b><small>{sourceName(source)}</small></span></span>
          <span>{pattern}</span><span>{metric}</span><ChevronRight size={16} />
        </Link>)}
    </div>
  </>;
}

export function Scene({ source }: { source: string }) {
  const item = scenarios.find(s => s.source === source);
  if (!item) return <Overview />;
  const { name, pattern, metric, direction, test } = item;
  const options = data.configurations.filter(r => r.sources.includes(source))
    .sort((a,b) => Number(b.uses[0].startsWith(direction)) - Number(a.uses[0].startsWith(direction)));
  return <>
    <div className="wk-title"><h1>{name}</h1>
      {pools.includes(source) && <Link to={path("recipe/" + source)} className="wk-primary">构造负载<ArrowRight size={16} /></Link>}
    </div>
    <dl className="wk-stats">
      <div><dt>数据来源</dt><dd><Link to={path("profiles/" + source)}>{sourceName(source)}<ChevronRight size={16} /></Link></dd></div>
      <div><dt>请求特征</dt><dd>{pattern}</dd></div><div><dt>关注指标</dt><dd>{metric}</dd></div>
    </dl>
    <div className="wk-heading"><h2>实验思路</h2></div>
    <div className="wk-box"><h3>{data.directions.find(d => d.id === direction)?.title}</h3><p>{test}</p>
      <Link className="wk-link" to={path("catalog/" + direction + "/main")}>查看优化方向<ArrowRight size={15} /></Link>
    </div>
    <div className="wk-heading"><h2>相关{options.length ? "负载" : "材料"}</h2>
      {!!options.length && <Link to={path("instances?source=" + source)}>全部 {options.length} 份<ArrowRight size={15} /></Link>}
    </div>
    <div className="wk-list">
      {source === "LONGBENCH" && <Link to={path("profiles/LONGBENCH/lengths")}>LongBench · Qasper 长输入选样<ChevronRight size={16} /></Link>}
      {options.slice(0, 5).map(r => <Link key={r.key} to={path("instances/detail/" + encodeURIComponent(r.key))}>{r.title}<ChevronRight size={16} /></Link>)}
    </div>
  </>;
}
