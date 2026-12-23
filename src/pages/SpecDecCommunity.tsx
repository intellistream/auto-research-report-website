import SpecDecLayout from "./SpecDecLayout";
import { SearchField } from "../shell/Controls";
import { normalizeTerms } from "../navigation-terms";
import { useSearchParams } from "react-router-dom";
import type { Topic } from "./TopicPages";
import { EvidenceList, EvidenceTimeline } from "./TopicEvidence";
import "./specdec-weekly.css";

export function liveSpecDecEntries(topic: Topic, query: URLSearchParams, includeFacets = true) {
  const term = normalizeTerms(query.get("q") ?? "").trim();
  const repo = query.get("repo"), label = query.get("label");
  return [...new Map(topic.entries.map(entry => [entry.workId, entry])).values()].filter(entry =>
    (!includeFacets || ((!repo || entry.repository === repo) && (!label || entry.label === label))) &&
    (!term || normalizeTerms([entry.workId, entry.title, entry.summary, entry.number, topic.labels[entry.label]].join(" ")).includes(term)));
}

export default function SpecDecCommunity({ topic }: { topic: Topic }) {
  const [query, setQuery] = useSearchParams();
  const day = query.get("day");
  const rows = liveSpecDecEntries(topic, query, false).filter(entry => !day || entry.day === day);
  function selectDay(value: string) {
    const next = new URLSearchParams(query);
    if (value === day) next.delete("day");
    else next.set("day", value);
    setQuery(next, { replace: true });
  }
  const filtered = liveSpecDecEntries(topic, query);
  function search(value: string) {
    const next = new URLSearchParams({ view: "evidence" });
    for (const key of ["repo", "label", "day"]) {
      const current = query.get(key);
      if (current) next.set(key, current);
    }
    if (value) next.set("q", value);
    setQuery(next, { replace: true });
  }
  return <section className="specdec-community specdec-week-library">
    <h2>PR 与趋势</h2>
    <div className="topic-filters specdec-week-search" role="search" aria-label="检索推测解码 PR">
      <SearchField caption="关键词" label="关键词" value={query.get("q") ?? ""} placeholder="PR 编号、模型或机制" onValue={search} />
      {day && <button type="button" onClick={() => selectDay(day)}>{day} ×</button>}
      {["q", "repo", "label", "day"].some(key => query.has(key)) &&
        <button type="button" onClick={() => setQuery({ view: "evidence" }, { replace: true })}>重置筛选</button>}
    </div>
    <EvidenceTimeline topic={{ ...topic, entries: filtered }} scrollable selectedDay={day} onSelectDay={selectDay} />
    <EvidenceList entries={rows} labels={topic.labels} />
  </section>;
}

export function SpecDecCommunityPage({ topic }: { topic: Topic }) {
  return <SpecDecLayout><SpecDecCommunity topic={topic} /></SpecDecLayout>;
}
