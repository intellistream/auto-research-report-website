// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ResearchProgress } from "./WorkbenchJobProgress";
import { parseJob, type Job } from "./workbench-api";
import { stageLabel, type ResearchStage } from "./workbench-job-stages";

afterEach(cleanup);

function renderProgress(job: Pick<Job, "status" | "stage" | "stageHistory">, interrupted = false) {
  return render(<ResearchProgress job={job} interrupted={interrupted} />);
}

describe("workbench job progress", () => {
  it("announces a queued request without inventing a sequence of stages", () => {
    renderProgress({ status: "queued" });
    expect(screen.getByRole("status").textContent).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("keeps repeated stages in server order and appends one newer stage", () => {
    const stageHistory: ResearchStage[] = ["searching", "synthesizing", "supplementing_1",
      "synthesizing", "reviewing", "supplementing_2"];
    const job = { status: "running" as const, stageHistory, stage: stageHistory.at(-1) };
    const { rerender } = renderProgress(job);
    const check = (stages: ResearchStage[]) => {
      const items = screen.getAllByRole("listitem", { hidden: true });
      expect(items).toHaveLength(stages.length);
      items.forEach((item, i) => expect(item.textContent).toContain(stageLabel(stages[i])));
      expect(items.filter(item => item.getAttribute("aria-current") === "step")).toEqual([items.at(-1)]);
    };
    check(stageHistory);
    rerender(<ResearchProgress job={{ ...job, stage: "reviewing" }} />);
    check([...stageHistory, "reviewing"]);
    expect(stageHistory).toHaveLength(6);
  });

  it.each([
    ["running", true, "searching", "unknown"],
    ["failed", false, "rendering", "failed"],
    ["failed", false, undefined, "unknown"],
  ] as const)("preserves the last known stage for %s without asserting success", (status, interrupted, stage, expected) => {
    const { container } = renderProgress({ status, stage, stageHistory: ["searching"] }, interrupted);
    const current = container.querySelector('[aria-current="step"]')!;
    expect(current.getAttribute("data-state")).toBe(expected);
    expect(screen.getByRole("status").textContent).toContain(stageLabel(stage ?? "searching"));
  });

  it("closes the record on completion and omits a missing history", () => {
    const { container, rerender } = renderProgress({ status: "complete", stageHistory: ["searching", "rendering"] });
    expect(container.querySelector("details")?.open).toBe(false);
    expect(screen.getAllByRole("listitem", { hidden: true })).toHaveLength(2);
    expect(container.querySelector("[aria-current]")).toBeNull();
    rerender(<ResearchProgress job={{ status: "complete" }} />);
    expect(container.childElementCount).toBe(0);
  });

  it("filters unknown and non-string stage values and bounds the retained history", () => {
    const record = { id: "job", studyId: "s", status: "running", query: "a", number: 1, createdAt: "2026-01-01", days: 7 };
    const job = parseJob({ ...record, stage: "constructor",
      stageHistory: ["searching", ["rendering"], { toString: "x" }, "unknown", "processing"] }, "s");
    expect(job.stage).toBeUndefined();
    expect(job.stageHistory).toEqual(["searching", "processing"]);
    expect(stageLabel("toString")).toBeUndefined();
    const long = parseJob({ ...record, stageHistory: ["searching", ...Array(32).fill("reviewing")] }, "s");
    expect(long.stageHistory).toEqual(Array(32).fill("reviewing"));
  });
});
