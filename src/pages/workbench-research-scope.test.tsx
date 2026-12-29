// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseJob, WorkbenchApi, type Job } from "./workbench-api";
import WorkbenchJobCard from "./WorkbenchJobCard";
import WorkbenchReport from "./WorkbenchReport";
import WorkbenchReportPanel from "./WorkbenchReportPanel";
import WorkbenchReportOverview from "./WorkbenchReportOverview";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const raw = (id: string, researchScope?: unknown) => ({
  id, reportId: id, studyId: "study", number: 1, query: "same.pdf 仅检索公开资料", days: 30,
  createdAt: "2026-01-01T00:00:00Z", userReadableUntil: "2099-01-01T00:00:00Z",
  status: "complete", reviewStatus: "approved", reportVersion: "v1", researchScope,
  report: { html: `/api/research/studies/study/jobs/${id}/report.html` },
});
const parse = (id: string, scope?: unknown) => parseJob(raw(id, scope), "study");
const note = { name: "检索范围" };
const api = () => ({ report: vi.fn(async () => new Blob(["I read same.pdf"])) }) as unknown as WorkbenchApi;

it("accepts only the bound owner field, never the query, status or an unrecognized value", () => {
  expect(parse("a", "public_only").researchScope).toBe("public_only");
  for (const scope of [undefined, null, true, "public_only ", "PUBLIC_ONLY", { mode: "public_only" }])
    expect(parse("a", scope).researchScope).toBeUndefined();
  for (const patch of [{ reportId: null }, { status: "running" }, { reportExpired: true }, { report: {} }])
    expect(parseJob({ ...raw("a", "public_only"), ...patch }, "study").researchScope).toBeUndefined();
  expect(() => parseJob({ ...raw("a", "public_only"), reportId: "b" }, "study")).toThrow();
});

it("keeps downloadable cards independent and hides the notice when access ends", () => {
  const card = (job: Job) => <WorkbenchJobCard key={job.id} job={job} api={api()} available busy={false}
    interrupted={false} retryDisabled={false} onRetry={vi.fn()} onOpen={vi.fn()} onRemove={vi.fn()} />;
  const a = parse("a", "public_only");
  const view = render(<ol>{card(a)}{card(parse("b"))}</ol>);
  const label = (id: string) => within(screen.getByTestId("job-" + id)).getByRole("group", note).textContent;
  expect(label("a")).toContain("未随研究请求发送");
  expect(label("a")).toContain("下载");
  expect(label("b")).toContain("未核实");
  view.rerender(<ol>{card({ ...a, reportExpired: true })}</ol>);
  expect(screen.queryByRole("group", note)).toBeNull();
});

it("drops the previous version and ignores a late preview, without labeling admin reads", async () => {
  let finish!: (b: Blob) => void;
  const first = new Promise<Blob>(resolve => { finish = resolve; });
  const client = api();
  vi.mocked(client.report).mockReturnValueOnce(first);
  const show = (job: Job, owner = true) => <WorkbenchReport api={client} available job={job} enforceDeadline={owner}/>;
  const view = render(show(parse("a", "public_only")));
  expect(screen.getByRole("group", note).textContent).toContain("仅检索公开");
  view.rerender(show({ ...parse("a"), reportVersion: "v2" }));
  await act(async () => finish(new Blob(["old version"])));
  expect(screen.getByRole("group", note).textContent).toContain("未核实");
  expect(client.report).toHaveBeenCalledTimes(2);
  expect(vi.mocked(client.report).mock.calls[0][3]?.aborted).toBe(true);
  view.rerender(show(parse("a", "public_only"), false));
  expect(screen.queryByRole("group", note)).toBeNull();
});

it("does not attach a previous detail or a list assertion to a new reader", () => {
  const list = parse("b", "public_only");
  const show = (job: Job) => <WorkbenchReportPanel api={api()} available job={job} jobId="b"
    jobs={[list]} context="测试" onClose={vi.fn()} />;
  const view = render(show(parse("a", "public_only")));
  expect(screen.queryByRole("group", note)).toBeNull();
  view.rerender(show(parse("b")));
  expect(screen.getByRole("group", note).textContent).toContain("未核实");
});

it("ignores a late owner response across routes and refreshes the current scope", async () => {
  const client = api();
  let finish!: (job: Job) => void;
  client.ownerReports = vi.fn(async () => ({ items: [parse("b", "public_only")] }));
  client.ownerReport = vi.fn().mockImplementationOnce(() => new Promise<Job>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(parse("b")).mockResolvedValueOnce(parse("b", "public_only"));
  const show = (jobId: string, revision = 0) => <WorkbenchReportOverview api={client} jobId={jobId} revision={revision}
    deletedReports={new Set()} available onOpen={vi.fn()} onClose={vi.fn()} onSource={vi.fn()} onArchives={vi.fn()} />;
  const view = render(show("a"));
  view.rerender(show("b"));
  await act(async () => finish(parse("a", "public_only")));
  expect(screen.getByRole("group", note).textContent).toContain("未核实");
  await act(async () => view.rerender(show("b", 1)));
  expect(screen.getByRole("group", note).textContent).toContain("仅检索公开");
});
