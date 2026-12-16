import { memo, useState, type FormEvent } from "react";
import { ArrowRight, ArrowUpRight, Search } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import type { Catalog } from "../pages/report-preview-data";
import type { FlowIndex } from "../pages/chapter-intros";
import { prepareHomeQuestion } from "../pages/research-prefill";
import spotlight from "virtual:topic-spotlight";
import { TopicArt } from "./TopicArt";
import ModRibbon from "./ModRibbon";

// Editorial headlines are bound to the exact “本日归纳” revision. Future or
// amended reports automatically use an actual PR title from the current issue.
const headlines: Record<string, string> = {
  "37178dd0b1a025faacb42bcc833542da450e45b68d02dee59cd8cba71589a8dc": "按需更新稀疏权重，复用内核编译结果",
  "3298725d2416dbbcbe3e9e75e10aeacb4ba2c88a8d4fc14db4049aab6fa9203e": "修正缓存交接与草稿模型精度，减少候选被误拒",
  "d1d5e70edd3d94617e7ccc95ffc274901b46601a66665980fe3f8b473d882eb3": "提前重排专家权重，把重复开销移出解码路径",
  "29d68e65e6b62a17597ac02499cd35282830fb873ea8abeccbbd583cd5ba36a0": "跨阶段共享 KV 缓存，按需分配主机内存与显存",
};
const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function Issue({ catalog, data, day }: { catalog: Catalog; data: FlowIndex; day: string }) {
  const record = catalog.days[day];
  const counts = record.versions.find(v => v.sha256 === record.current)?.counts;
  const entry = data.entries.find(item => item.day === day && item.version === record.current && item.title?.trim());
  const title = headlines[record.current] || (entry ? "本期选读 · " + entry.title : "vLLM 与 vLLM Ascend 推理性能日报");
  return (
    <Link className="research-day" to={"/reports/" + day}>
      <time dateTime={day}>{day.slice(5).replace("-", ".")}<small>{weekdays[new Date(day + "T00:00:00Z").getUTCDay()]}</small></time>
      <span className="issue-heading">{title}</span>
      <span className="issue-stats">
        <span>vLLM <b>{counts?.upstream ?? "—"}</b></span>
        <span>Ascend <b>{counts?.ascend ?? "—"}</b></span>
        {!!counts?.papers && <span>论文 <b>{counts.papers}</b></span>}
      </span>
      <ArrowUpRight aria-hidden size={20} />
    </Link>
  );
}

const topics = [
  { id: "speculative-decoding", kind: "draft", en: "SPECULATIVE DECODING", title: "推测解码",
    text: "草稿模型先提出一串候选，目标模型如何一次验证多个 Token？" },
  { id: "kv-reuse", kind: "cache", en: "KV CACHE REUSE", title: "KV 缓存复用",
    text: "当多个请求共享相同前缀，哪些注意力计算可以直接复用？" },
  { id: "pd-disaggregation", kind: "transfer", en: "PREFILL / DECODE", title: "P/D 分离",
    text: "把输入处理和逐步生成分配给不同实例，传输成本会怎样影响延迟？" },
] as const;
const suggestions = ["推测解码", "KV Cache", "P/D 分离", "请求调度"];

function AskResearch() {
  const navigate = useNavigate();
  const [question, setQuestion] = useState("");
  function open(text: string) {
    prepareHomeQuestion(text);
    navigate("/research");
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    open(question);
  }
  return (
    <section className="home-ask" aria-labelledby="home-ask-title">
      <div className="research-kicker" lang="en">EXPLORE FURTHER</div>
      <h2 id="home-ask-title">你想研究什么？</h2>
      <form onSubmit={submit} role="search" aria-label="研究查询">
        <Search size={21} aria-hidden />
        <input type="search" aria-label="研究问题" placeholder="输入技术问题、PR 编号或论文关键词"
          maxLength={120} value={question} onChange={e => setQuestion(e.target.value)} />
        <button type="submit" aria-label="进入研究查询"><ArrowRight size={21} aria-hidden /></button>
      </form>
      <div className="home-suggestions">
        {suggestions.map(word => (
          <button type="button" key={word} aria-label={"研究查询 · " + word} onClick={() => open(word)}>{word}</button>
        ))}
      </div>
    </section>
  );
}

export default memo(function ResearchIndex({ catalog, data, days }: {
  catalog: Catalog; data: FlowIndex; days: string[];
}) {
  return (
    <div className="research-index">
      <section aria-labelledby="recent-reports-title">
        <div className="research-kicker" lang="en">01 / RESEARCH UPDATES</div>
        <header>
          <h2 id="recent-reports-title">近期研究动态</h2>
          <Link to="/reports">全部 {days.length} 期日报 <ArrowUpRight size={16} aria-hidden /></Link>
        </header>
        <div className="research-days">
          {days.slice(0, 4).map(day => <Issue key={day} catalog={catalog} data={data} day={day} />)}
        </div>
      </section>
      <section aria-labelledby="spotlight-topic-title">
        <div className="research-kicker" lang="en">02 / RESEARCH TOPICS</div>
        <header>
          <h2 id="spotlight-topic-title">核心推理技术专题</h2>
          <Link to="/topics">全部专题 <ArrowUpRight size={16} aria-hidden /></Link>
        </header>
        <div className="research-topics">
          {topics.map(topic => (
            <Link key={topic.id} to={"/topics/" + topic.id} className="topic-feature">
              <TopicArt kind={topic.kind} />
              <small lang="en">{topic.en}</small>
              <h3>{topic.title} <ArrowUpRight size={21} aria-hidden /></h3>
              <p>{topic.text}</p>
            </Link>
          ))}
        </div>
        <div className="home-reading-links">
          <div>
            <strong>推测解码</strong>
            <Link to="/topics/speculative-decoding?view=analysis">剖析引用 {spotlight.citations} 条 PR</Link>
            {spotlight.leads !== undefined && <Link to="/topics/speculative-decoding?view=evidence">社区线索 {spotlight.leads} 条</Link>}
          </div>
          <div>
            <strong>延伸阅读</strong>
            <Link to="/topics/aclgraph">ACL Graph：昇腾推理图执行</Link>
            <Link to="/topics/distributed-inference-control-plane">分布式推理控制面：调度、KV 与实例池</Link>
          </div>
        </div>
      </section>
      <section className="home-practice" aria-labelledby="home-practice-title">
        <div className="research-kicker" lang="en">03 / ENGINEERING PRACTICE</div>
        <header>
          <h2 id="home-practice-title">从社区研究到工程实践</h2>
          <div className="practice-links">
            <Link to="/group-mods">探索组内 MOD <ArrowUpRight size={16} aria-hidden /></Link>
            <Link to="/group-mods?view=research-community">MOD 与社区对照 <ArrowUpRight size={16} aria-hidden /></Link>
          </div>
        </header>
        <ModRibbon />
      </section>
      <AskResearch />
    </div>
  );
});
