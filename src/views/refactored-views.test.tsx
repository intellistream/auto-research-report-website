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
  it("links the overview to the latest report, topics and research evidence", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/"]}>
        <SiteLayout catalog={catalog} days={days} wide>
          <OverviewPage catalog={catalog} days={days} result={{ data: flow }} />
        </SiteLayout>
      </MemoryRouter>,
    );

    expect(html).toContain("推理性能研报");
    expect(html).toContain(days[0]);
    expect(html).toContain('href="/reports/latest"');
    expect(html).toContain('href="/topics/kv-reuse"');
    expect(html).toContain('href="/topics/pd-disaggregation"');
    expect(html).toContain('href="/group-mods?view=research-community"');
    expect(html).toContain('href="/topics/speculative-decoding?view=analysis"');
    expect(html).toContain('href="/topics/speculative-decoding?view=evidence"');
    expect(html).toContain('href="/topics/distributed-inference-control-plane"');
    expect(html).toContain('href="/topics/aclgraph"');
  });

  it("links all archived issues in reverse chronological order", () => {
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
    expect(html).toContain("原始来源");
    expect(html).toContain("vLLM #61788");
  });

  it("routes the Speculative Decoding guide to evidence instead of legacy tabs", () => {
    const specHtml = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/topics/speculative-decoding"]}>
        <Routes>
          <Route path="/topics/:topicId?" element={<TopicPages index={topics} />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(specHtml).toContain("view=evidence");
    expect(specHtml).not.toContain("view=paper");
    expect(specHtml).not.toContain("view=report");
  });
});
