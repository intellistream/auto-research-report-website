import { memo } from "react";
import { ArrowDown, ArrowUpRight, BookOpen, GitPullRequest } from "lucide-react";
import { Link } from "react-router-dom";
import "./research-cover.css";

// Two bundles of fine curves twist through each other. Only the light
// markers animate, leaving the geometry static during filtering and scroll.
const SignalField = memo(function SignalField() {
  return <svg className="signal-field" viewBox="0 0 860 300" preserveAspectRatio="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="signal-front" x2="1" y2=".12">
        <stop stopColor="#485fff" stopOpacity="0" />
        <stop offset=".28" stopColor="#7595ff" />
        <stop offset=".51" stopColor="#b1faff" />
        <stop offset=".78" stopColor="#83a9ff" />
        <stop offset="1" stopColor="#5d73ff" />
      </linearGradient>
      <linearGradient id="signal-back">
        <stop stopColor="#466aff" stopOpacity="0" />
        <stop offset=".38" stopColor="#5170ff" />
        <stop offset=".74" stopColor="#a69bff" />
        <stop offset="1" stopColor="#5aeeff" />
      </linearGradient>
      <pattern id="field-dots" width="22" height="22" patternUnits="userSpaceOnUse">
        <circle cx="1" cy="1" r=".8" fill="#afc8ff" opacity=".45" />
      </pattern>
    </defs>
    <rect width="860" height="300" fill="url(#field-dots)" />
    <g fill="none" stroke="url(#signal-back)" strokeWidth=".75">
      {Array.from({length: 52}, (_, i) => <path key={i} opacity={0.82 - i * 0.01}
        d={`M-10 255 C270 ${330 - i * 6} 247 ${30 + i * 3} 437 ${143 + i * 2.4} S687 ${361 - i * 7} 900 ${-56 + i * 4}`} />)}
    </g>
    <g fill="none" stroke="url(#signal-front)" strokeWidth=".9">
      {Array.from({length: 62}, (_, i) => <path key={i} opacity={0.86 - i * 0.008}
        d={`M-8 ${157 + i * 2.7} C218 ${390 - i * 4} 343 ${-85 + i * 1.9} 500 ${87 + i * 2.9} S741 ${315 - i * 5} 902 ${57 + i * 4}`} />)}
    </g>
    {[[304,108],[500,87],[690,207],[810,71],[210,213]].map(([x,y],i) =>
      <g key={x} transform={`translate(${x},${y})`}>
        <path d="M0 -300V300" stroke="#aadfff" opacity=".28" strokeDasharray="2 5" />
        <circle className="signal-beacon" r="8" stroke="#b6edff" fill="#5cb5ff" fillOpacity=".25" style={{animationDelay: -i + "s"}}/>
        <circle r="3" fill="#fff" />
      </g>)}
  </svg>;
});

export function ResearchCover({ day, weekday, local, counts, highlights }: {
  day: string;
  weekday: string;
  local: boolean;
  counts?: { upstream: number; ascend: number; papers: number };
  highlights: { number: string; title: string; evidence: string }[];
}) {
  return <section className="research-cover" aria-label="研报门户导览">
    <div className="cover-lead">
      <SignalField />
      <div className="cover-info">
        <div className="cover-date"><i />{local ? "本地最新日报" : "最新一期"}<time dateTime={day}>{day}</time>{weekday}</div>
        <h1>推理性能研报</h1>
        {counts && <div className="cover-counts">
          <span>vLLM <b>{counts.upstream}</b> PR</span>
          <span>vLLM Ascend <b>{counts.ascend}</b> PR</span>
          {counts.papers > 0 && <span>论文 <b>{counts.papers}</b> 篇</span>}
        </div>}
        <div className="cover-links">
          <Link to={`/reports/${day}`}>阅读本期 <ArrowUpRight size={17} aria-hidden /></Link>
          <button onClick={() => document.getElementById("lifecycle-explorer")?.scrollIntoView()} type="button">探索推理全景 <ArrowDown size={15} aria-hidden /></button>
          <Link className="cover-topics" to="/topics">技术专题 <BookOpen size={15} aria-hidden /></Link>
        </div>
      </div>
    </div>
    {highlights.length > 0 && <div className="cover-stories" aria-label="本期结论">
      {highlights.map(row => {
        const paper = !/^[AV]/.test(row.number);
        const Icon = paper ? BookOpen : GitPullRequest;
        return <Link key={row.number} to={`/reports/${day}?section=${row.number}`}>
          <span className="story-source" data-community={row.number[0]}>
            <Icon size={15} aria-hidden />{paper ? "论文" : row.number.startsWith("A") ? "vLLM Ascend" : "vLLM"}
            <b>{row.number}</b><ArrowUpRight size={18} aria-hidden />
          </span>
          <strong>{row.title}</strong>
          <p>{row.evidence}</p>
        </Link>;
      })}
    </div>}
  </section>;
}
