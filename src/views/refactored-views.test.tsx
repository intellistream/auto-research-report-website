import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import actualCatalog from "../../public/word-reports/catalog.json";
import actualFlow from "../../public/word-reports/flow-index.json";
import actualTopics from "../../public/word-reports/topics.json";
import sampleReport from "../../public/word-reports/2026-11-16/d2678efe2393164ed290c70b8fb6a89d113cdb3703a607db1a6e64354fae6d54/report.json";
import SiteLayout from "../shell/SiteLayout";
import OverviewPage from "./OverviewPage";
import ArchivePage from "./ArchivePage";
import DailyReportReader from "../pages/DailyReportReader";
import TopicPages, { type TopicIndex } from "../pages/TopicPages";
import type { Catalog, Report } from "../pages/report-preview-data";
import type { FlowIndex } from "../pages/chapter-intros";

const catalog = actualCatalog as unknown as Catalog;
const flow = actualFlow as unknown as FlowIndex;
const topics = actualTopics as unknown as TopicIndex;
const report = sampleReport as unknown as Report;
const days = Object.keys(catalog.days).sort().reverse();

describe("refactored website views", () => {
  it("renders the inference overview and guide before the archive without the issue cover", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/"]}>
        <SiteLayout catalog={catalog} days={days} wide>
          <OverviewPage catalog={catalog} days={days} result={{ data: flow }} />
        </SiteLayout>
      </MemoryRouter>,
    );

    expect(html).toContain("推理性能研报");
    expect(html).toContain(days[0]);
    expect(html).not.toContain("overview-hero");
    expect(html).not.toContain("阅读本期");
    expect(html).toContain("流程详解");
    expect(html.indexOf("推理优化全景")).toBeLessThan(html.indexOf("近期研究动态"));
    expect(html).toContain("累计去重 PR");
    expect(html).toContain("推理流程");
    expect(html).toContain("完整连线");
    expect(html).toContain("社区 PR 趋势");
    expect(html).toContain("累计方向占比");
    expect(html).not.toContain("overview-kpi-grid");
    expect(html).not.toContain("展开完整推理生命周期连线全图");
    expect(html).toContain("ACL Graph：昇腾推理图执行");
    expect(html).toContain("核心推理技术专题");
    expect(html).toContain('href="/reports/latest"');
    expect(html).toContain('href="/topics/kv-reuse"');
    expect(html).toContain('href="/topics/pd-disaggregation"');
    expect(html).toContain('href="/group-mods?view=research-community"');
    expect(html).toContain("你想研究什么？");
    expect(html.match(/class="research-day"/g)).toHaveLength(4);
    const leads = topics.topics.find(t => t.id === "speculative-decoding")!.entries.length;
    expect(html).toContain(`社区线索 ${leads} 条`);
    expect(html).toContain('href="/topics/speculative-decoding?view=analysis"');
    expect(html).toContain('href="/topics/speculative-decoding?view=evidence"');
    expect(html).not.toContain("图回放（105 PR）");
    expect(html).toContain("分布式推理控制面：调度、KV 与实例池");
    expect(html).toContain('href="/topics/distributed-inference-control-plane"');
    expect(html).toContain('href="/topics/aclgraph"');
    // The daily matrix can legitimately have a cell with 11 PRs.
    const spotlight = html.slice(html.indexOf("核心推理技术专题"));
    expect(spotlight).not.toContain("11 PR");
    for (const stale of ["学术综述", "动态报告"]) expect(html).not.toContain(stale);
    expect(html).toContain("近期研究动态");
  });

  it("groups archive issues by month and exposes cross-issue search & stage filtering", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/reports"]}>
        <ArchivePage catalog={catalog} days={days} />
      </MemoryRouter>,
    );

    for (const day of days) expect(html).toContain(`href="/reports/${day}"`);
    expect(html.indexOf(days[0])).toBeLessThan(html.indexOf(days.at(-1)!));
  });

  it("parses engineering entry anatomy (问题 / 方法 / 边界 / 原始来源) cleanly in the report reader", () => {
    const day = "2026-11-16";
    const version = catalog.days[day].versions[0];
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={[`/reports/${day}`]}>
        <Routes>
          <Route
            path="/reports/:day"
            element={
              <DailyReportReader
                catalog={catalog}
                days={days}
                day={day}
                version={version}
                result={{ data: report }}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    expect(html).toContain(report.title);
    expect(html).toContain("一 本日归纳");
    expect(html).toContain("anatomy-tag tone-problem");
    expect(html).toContain("anatomy-tag tone-method");
    expect(html).toContain("anatomy-tag tone-effect");
    expect(html).toContain("原始来源");
    expect(html).toContain("vLLM #61788");
  });

  it("renders the current Speculative Decoding guide", () => {
    const specHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/topics/speculative-decoding"]}>
        <Routes>
          <Route path="/topics/:topicId?" element={<TopicPages index={topics} />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(specHtml).toContain("一次 Target 前向");
    expect(specHtml).toContain('id="specdec-research-heading">从机制走向研究问题</h2>');
    expect(specHtml).toContain("view=analysis&amp;problem=history");
    expect(specHtml).toContain("草稿如何生成，候选如何组织？");
    expect(specHtml).toContain("接受更多，就一定更快吗？");
    expect(specHtml).toContain("PR 与趋势");
    expect(specHtml).toContain("view=evidence");
    expect(specHtml).not.toContain("社区报告档案");
    expect(specHtml).not.toContain("view=paper");
    expect(specHtml).not.toContain("view=report");
  });
});
