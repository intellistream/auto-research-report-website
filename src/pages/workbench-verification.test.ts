// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchSkillRunPanel } from "./WorkbenchSkillRunPanel";
import { verificationMessages, verificationSummary, type StageVerification, type WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { skillRunPartialFixture } from "./workbench-skill-runs-fixtures";

afterEach(cleanup);
const projection: StageVerification = {
  attempt: 1, stage: "ingest_evidence", finish: "stop", charsInBody: 10, charsStored: 10, elapsedMs: 10,
  groups: 40, atoms: 42, located: 40, supported: 0, flagged: 2, codes: [], issues: [], nextAction: "review",
};
it("separates locator rate from support and translates every warning", () => {
  expect(verificationSummary(projection)).toBe("正文已保存 · 引文核验 40/42 · 2 处页码待对照原文");
  expect(verificationSummary({ ...projection, located: 0, atoms: 0 })).toContain("无引文");
  for (const code of ["empty_output", "provider_error", "output_length", "transport_limit", "source_revoked",
    "lease_lost", "billing_unknown", "store_failed", "citation_syntax", "unknown_alias", "page_outside_packet",
    "ambiguous_locator", "missing_citation", "heading_missing", "thin_section", "visual_unverified"])
    expect(verificationMessages.get(code)).toMatch(/[一-龥]/);
});
it.each(["output_length", "billing_unknown"])("first stage %s is red, revocation clears drafts", async errorCode => {
  const run = { ...skillRunPartialFixture, state: "failed", completedStages: [], artifacts: [], errorCode };
  const api = {
    getSkillRun: vi.fn(async () => run),
    getVerification: async () => ({ ...projection, finish: errorCode }),
    getStageContent: async () => ({ markdown: "受限残稿", readableUntil: Date.now() / 1000 + 60 }),
  } as unknown as WorkbenchSkillRunsApi;
  const panel = (epoch: number) => createElement(WorkbenchSkillRunPanel, {
    api, projectId: "p1", runIds: ["run-A"], authzEpoch: epoch, canWrite: true,
  });
  const view = render(panel(1));
  await screen.findByText("受限残稿");
  expect(screen.getByText("失败").dataset.state).toBe("failed");
  expect(screen.queryByText("继续下一阶段")).toBeNull();
  expect((screen.getByText("重试本阶段") as HTMLButtonElement).disabled).toBe(errorCode === "billing_unknown");
  run.state = "revoked";
  view.rerender(panel(2));
  expect(screen.queryByText("受限残稿")).toBeNull();
  expect(screen.queryByText(/截至第/)).toBeNull();
});
