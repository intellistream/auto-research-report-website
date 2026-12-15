import { ArrowDown, ArrowUpRight, BookOpen, GitPullRequest } from "lucide-react";
import { Link } from "react-router-dom";
import "./research-cover.css";

export function ResearchCover({ day, weekday, local, counts, highlights }: {
  day: string;
  weekday: string;
  local: boolean;
  counts?: { upstream: number; ascend: number; papers: number };
  highlights: { number: string; title: string; evidence: string }[];
}) {
  return <section className="research-cover" aria-label="研报门户导览">
    <div className="cover-lead">
      <div className="cover-meta-row">
        <div className="cover-date">
          <i aria-hidden="true" />
          <span>{local ? "本地最新日报" : "最新一期"}</span>
          <time dateTime={day}>{day}</time>
          <span className="cover-weekday">{weekday}</span>
        </div>
        {counts && <div className="cover-counts">
          <span className="cover-count-chip vllm"><i aria-hidden="true" />vLLM <b>{counts.upstream}</b> PR</span>
          <span className="cover-count-chip ascend"><i aria-hidden="true" />vLLM Ascend <b>{counts.ascend}</b> PR</span>
          {counts.papers > 0 && <span className="cover-count-chip paper"><i aria-hidden="true" />论文 <b>{counts.papers}</b> 篇</span>}
        </div>}
      </div>

      <div className="cover-main-row">
        <div className="cover-info">
          <h1>推理性能研报</h1>
          <p className="cover-subtitle">持续追踪大模型推理引擎工程演进，沿单次请求全生命周期定位优化机制与源码证据。</p>
        </div>
        <div className="cover-links">
          <Link className="cover-cta-primary" to={`/reports/${day}`}>阅读本期 <ArrowUpRight size={16} aria-hidden /></Link>
          <button className="cover-cta-secondary" onClick={() => document.getElementById("lifecycle-explorer")?.scrollIntoView({ behavior: "smooth" })} type="button">探索推理全景 <ArrowDown size={15} aria-hidden /></button>
          <Link className="cover-topics" to="/topics"><BookOpen size={15} aria-hidden />技术专题</Link>
        </div>
      </div>
    </div>

    {highlights.length > 0 && <div className="cover-stories" aria-label="本期结论">
      {highlights.map(row => {
        const paper = !/^[AV]/.test(row.number);
        const Icon = paper ? BookOpen : GitPullRequest;
        return <Link key={row.number} to={`/reports/${day}?section=${row.number}`}>
          <span className="story-source" data-community={row.number[0]}>
            <Icon size={14} aria-hidden />{paper ? "论文" : row.number.startsWith("A") ? "vLLM Ascend" : "vLLM"}
            <b>{row.number}</b><ArrowUpRight size={16} aria-hidden />
          </span>
          <strong>{row.title}</strong>
          <p>{row.evidence}</p>
        </Link>;
      })}
    </div>}
  </section>;
}
