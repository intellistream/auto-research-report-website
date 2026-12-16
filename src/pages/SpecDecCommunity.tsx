import { useSearchParams } from "react-router-dom";
import type { Topic } from "./TopicPages";
import { EvidenceList, EvidenceTimeline } from "./TopicEvidence";
import "./specdec-weekly.css";

export function liveSpecDecEntries(topic: Topic, query: URLSearchParams, includeFacets = true) {
  const term = (query.get("q") ?? "").normalize("NFKC").trim().toLowerCase();
  const repo = query.get("repo"), label = query.get("label");
  const exactPr = term.match(/^#?(\d+)$/)?.[1];
  return [...new Map(topic.entries.map(entry => [entry.workId, entry])).values()].filter(entry =>
    (!includeFacets || ((!repo || entry.repository === repo) && (!label || entry.label === label))) &&
    (!term || (exactPr ? entry.workId.split("#").at(-1) === exactPr
      : [entry.workId, entry.title, entry.summary, entry.number, topic.labels[entry.label]].join(" ").normalize("NFKC").toLowerCase().includes(term))));
}

export default function SpecDecCommunity({ topic }: { topic: Topic }) {
  const [query, setQuery] = useSearchParams();
  const rows = liveSpecDecEntries(topic, query, false);
  const filtered = liveSpecDecEntries(topic, query);
  const all = liveSpecDecEntries(topic, new URLSearchParams());
  const latestDay = all.reduce((latest, entry) => entry.day > latest ? entry.day : latest, "");
  function search(value: string) {
    const next = new URLSearchParams({ view: "evidence" });
    for (const key of ["repo", "label"]) {
      const current = query.get(key);
      if (current) next.set(key, current);
    }
    if (value) next.set("q", value);
    setQuery(next, { replace: true });
  }
  return <section className="specdec-community specdec-week-library">
    <header className="sd-community-header">
      <div><p className="specdec-guide-eyebrow">COMMUNITY · ENGINEERING EVIDENCE</p><h2>社区工程进展</h2>
        <p>随日报更新的推测解码 PR，按收录日统计并去重。研究问题页只选取其中有代表性的证据。</p></div>
      <div className="sd-community-stats"><div><strong>{all.length}</strong><span>累计收录 PR</span></div><div><strong>{filtered.length}</strong><span>当前筛选</span></div>{latestDay && <div><strong>{latestDay}</strong><span>最新收录日</span></div>}</div>
    </header>
    <div className="topic-filters specdec-week-search" role="search" aria-label="检索推测解码 PR">
      <label>关键词<input type="search" value={query.get("q") ?? ""} placeholder="#PR 编号、模型或机制" onChange={event => search(event.target.value)} /></label>
      <button type="button" disabled={!query.get("q") && !query.get("repo") && !query.get("label")} onClick={() => setQuery({ view: "evidence" }, { replace: true })}>清空筛选</button>
    </div>
    <EvidenceTimeline topic={{ ...topic, entries: filtered }} scrollable />
    <EvidenceList entries={rows} labels={topic.labels} />
  </section>;
}
