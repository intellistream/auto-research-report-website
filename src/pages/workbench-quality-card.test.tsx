// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchProgressCard } from "./WorkbenchAgentToolCard";
import type { ResearchCard } from "./workbench-agent-contracts";
import { parseResearchQuality, type QualityStatus, type ResearchQuality } from "./workbench-quality";

const query = "请比较专家卸载机制、证据边界与最小验证方案。".repeat(15);
const projection = (qualityStatus: QualityStatus): ResearchQuality => ({ qualityStatus,
  bodyProduced: ["sufficient", "limited"].includes(qualityStatus),
  evidence: qualityStatus === "sufficient" ? { papersRetrieved: 2, papersRead: 1, directSources: 1, relatedSources: 1 }
    : { papersRetrieved: 0, papersRead: 0, directSources: 0, relatedSources: 1 },
  missingRequirements: qualityStatus === "sufficient" ? [] : ["question:q2", "minimal_validation"],
  reasonCodes: qualityStatus === "sufficient" ? [] : ["no_papers", "related_only_pr"], nextActions: [],
});
const card = (extra: Partial<ResearchCard> = {}): ResearchCard => ({
  callId: "call1", sessionId: "session1", turnId: "turn1", toolName: "research_query", createdAt: 1,
  projectId: "study1", query, title: "专家卸载研究", days: 30, draft: { projectId: "study1", query, days: 30 },
  status: "confirmed", draftVersion: 1, authzVersion: 1, argumentsDigest: "digest", confirmationExpiresAt: 1,
  confirmationHash: "hash", researchIdempotencyKey: "old-submission", jobId: "old-job", reportId: "old-job",
  jobStatus: "complete", progressPhase: "ready", reportReady: true,
  quota: { dailyGenerationLimit: 5, charged: 1, active: 0, activeJobLimit: 1, day: "2026-12-07", resetsAt: "2100-01-01T00:00:00Z", remainingDaily: 4, remainingActive: 1, timezone: "Asia/Shanghai" },
  ...extra,
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("honest research completion cards", () => {
  it("distinguishes quality outcomes and keeps every delivered file accessible", () => {
    const open = vi.fn();
    const outcomes = new Set<string>();
    const { rerender } = render(<></>);
    for (const status of ["sufficient", "limited", "insufficient", "unavailable", "unknown"] as const) {
      const input = card(projection(status));
      rerender(<ResearchProgressCard card={input} onOpenReport={open} />);
      expect(screen.getByRole("region").getAttribute("data-quality")).toBe(status);
      const announcement = screen.getByRole("status").textContent?.trim();
      expect(announcement).toBeTruthy();
      outcomes.add(announcement!);
      expect(screen.getByRole("heading", { level: 3 }).textContent).toBe(input.title);
      expect(screen.getByText(input.query)).toBeTruthy();
      fireEvent.click(screen.getByRole("button"));
      expect(open).toHaveBeenCalledExactlyOnceWith(input.reportId);
      open.mockClear();
      if (status !== "sufficient" && status !== "unknown") {
        const note = screen.getByRole("note");
        expect(note.textContent).toContain("q2");
        expect(within(note).getAllByRole("listitem")).toHaveLength(2);
      }
    }
    expect(outcomes.size).toBe(5);
  });

  // The API tests cover individual reason codes. Exercise the UI fallback
  // for legacy, malformed and contradictory data reaching the component.
  it.each([
    {},
    { qualityStatus: "sufficient", bodyProduced: "true" },
    { ...projection("sufficient"), bodyProduced: false },
    { ...projection("sufficient"), reasonCodes: ["no_direct_evidence"] },
  ])("keeps the file readable without claiming success for invalid quality %j", invalid => {
    const data = card({ ...invalid as Partial<ResearchCard>, job: { reviewStatus: "approved", synthesisStatus: "generated" } });
    render(<ResearchProgressCard card={data} onOpenReport={vi.fn()} />);
    expect(screen.getByRole("region", { name: "研究进度" }).getAttribute("data-quality")).toBe("unknown");
    expect(screen.getByRole("button")).toBeTruthy();
  });

  it("renders sufficient for direct PR evidence without papers", () => {
    render(<ResearchProgressCard card={card({ ...projection("sufficient"), evidence: { papersRetrieved: 0, papersRead: 0, directSources: 1, relatedSources: 0 } })} onOpenReport={vi.fn()} />);
    expect(screen.getByRole("region").getAttribute("data-quality")).toBe("sufficient");
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("keeps separate, nonempty reasons for a failed synthesis", () => {
    const quality = { ...projection("unavailable"), missingRequirements: [], reasonCodes: ["budget_exhausted", "model_unavailable"] };
    render(<ResearchProgressCard card={card(quality)} onOpenReport={vi.fn()} />);
    const reasons = within(screen.getByLabelText("研究限制与停止原因")).getAllByRole("listitem");
    expect(reasons.map(item => item.textContent?.trim()).filter(Boolean)).toHaveLength(2);
    expect(reasons[0].textContent).not.toBe(reasons[1].textContent);
  });

  it.each([undefined, "😀".repeat(40), "<unsafe title>"])("bounds title fallback independently of the full question %s", title => {
    render(<ResearchProgressCard card={card({ title })} onOpenReport={vi.fn()} />);
    expect([...(screen.getByRole("heading", { level: 3 }).textContent || "")].length).toBeLessThanOrEqual(32);
    expect(screen.getByText(query)).toBeTruthy();
  });

  it.each([
    { reportArchived: true }, { progressPhase: "archived" as const }, { status: "deleted" as const },
    { userReadableUntil: "2000-01-01T00:00:00Z" }, { reportReady: false },
  ])("never offers unreadable or archived products %j", state => {
    render(<ResearchProgressCard card={card({ ...projection("insufficient"), ...state })} onOpenReport={vi.fn()} />);
    expect(screen.queryByRole("button")).toBeNull();
    if (state.reportReady !== false) expect(screen.queryByLabelText("研究质量")).toBeNull();
  });

  it.each([
    ["adjust_terms", "调整检索词后重新研究", 30],
    ["expand_days", "扩大时间范围", 90],
    ["retry_later", "稍后手动重试", 30],
  ] as const)("%s only opens an editable draft, without submission or charging", (action, label, days) => {
    const fetcher = vi.fn(), open = vi.fn(), refresh = vi.fn(), storage = vi.spyOn(Storage.prototype, "setItem");
    vi.stubGlobal("fetch", fetcher);
    const oldCard = card({ ...projection("insufficient"), nextActions: [{ action, label }] });
    render(<ResearchProgressCard card={oldCard} onOpenReport={open} onRefresh={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: label }));
    const draft = screen.getByRole("region", { name: "新研究草稿" });
    expect((within(draft).getByRole("textbox") as HTMLTextAreaElement).value).toBe(query);
    expect((within(draft).getByRole("combobox") as HTMLSelectElement).value).toBe(String(days));
    fireEvent.change(within(draft).getByRole("textbox"), { target: { value: "手动调整后的新问题" } });
    expect(oldCard.query).toBe(query); expect(oldCard.days).toBe(30);
    fireEvent.click(within(draft).getByRole("button"));
    expect(draft.isConnected).toBe(false);
    expect(fetcher).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled(); expect(storage).not.toHaveBeenCalled();
  });

  it("ignores unsafe next actions and extra source/trace fields", () => {
    const clean = parseResearchQuality({ ...projection("limited"), nextActions: [
      { action: "auto_paid_retry", label: "立即收费重跑" }, { action: "retry_later", label: "https://evil.test" },
      { action: "expand_days", label: "扩大时间范围", trace: "private trace", url: "https://evil.test" },
    ], questionCoverage: "private excerpt" });
    expect(clean.nextActions).toEqual([{ action: "expand_days", label: "扩大时间范围" }]);
    expect(JSON.stringify(clean)).not.toMatch(/private|https/);
  });
});

it("uses only the current bound job for the progress card's retrieval scope", () => {
  const job = { id: "old-job", reportId: "old-job", studyId: "study1", status: "complete", researchScope: "public_only" };
  const show = (extra: Partial<ResearchCard>) => <ResearchProgressCard card={card({ studyId: "study1", job, ...extra })} onOpenReport={vi.fn()} />;
  const view = render(show({}));
  const scope = () => screen.queryByRole("group", { name: "检索范围" })?.textContent;
  expect(scope()).toContain("仅检索公开");
  for (const extra of [{ jobId: "other" }, { projectId: "other" }, { job: undefined }, { job: { ...job, reportExpired: true } }]) {
    view.rerender(show(extra));
    expect(scope()).toContain("未核实");
  }
  view.rerender(show({ reportArchived: true }));
  expect(scope()).toBeUndefined();
});
