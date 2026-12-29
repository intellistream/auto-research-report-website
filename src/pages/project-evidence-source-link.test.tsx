// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import ProjectEvidenceSourceLink from "./ProjectEvidenceSourceLink";
import { projectEvidenceFixture } from "./workbench-project-evidence-fixtures";
const mock = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("./public-project-evidence", () => ({ loadCardEvidence: mock.load }));
afterEach(() => { cleanup(); mock.load.mockReset(); });
it("returns to the original pinned paper reference rather than the current editorial card", async () => {
  const revision = "a".repeat(64), key = "card:aclgraph:p1:paper-freetoken2026";
  const url = "https://arxiv.org/html/2608.16157v1#S3.SS3";
  mock.load.mockResolvedValue([{ sourceKey: key, url: "https://arxiv.org/abs/2608.16157v2", references: [{ refId: "ev1", section: "§3.3 / §4.1", sourceUrl: url }] }]);
  const item = { ...projectEvidenceFixture, sourceKey: key, pinnedRevision: revision, locator: { page: null, section: "§3.3 / §4.1", locationId: "ev1", parseVersion: revision } };
  render(<MemoryRouter><ProjectEvidenceSourceLink item={item}>FreeToken v1</ProjectEvidenceSourceLink></MemoryRouter>);
  expect((await screen.findByRole("link")).getAttribute("href")).toBe(url);
  expect(mock.load.mock.calls[0][0]).toBe(revision);
});
it("does not fall back to a current source when the pinned source is unavailable", async () => {
  mock.load.mockRejectedValue(new Error("withdrawn"));
  render(<MemoryRouter><ProjectEvidenceSourceLink item={{ ...projectEvidenceFixture, sourceKey: "card:aclgraph:p1:paper-freetoken2026", pinnedRevision: "a".repeat(64) }}>Paper</ProjectEvidenceSourceLink></MemoryRouter>);
  await screen.findByText(/原文版本不可用/); expect(screen.queryByRole("link")).toBeNull();
});
it("keeps daily version and text anchor in the existing Notes return route", () => {
  const version = "b".repeat(64), anchor = "pub-sel:v1?ptr=%2Fsections%2F0%2Fblocks%2F0%2Fparagraphs%2F0&s=0&e=3";
  const item = { ...projectEvidenceFixture, sourceKey: `daily:2026-12-29@${version}`, pinnedRevision: version, locator: { page: null, section: anchor, locationId: null, parseVersion: null } };
  render(<MemoryRouter><ProjectEvidenceSourceLink item={item}>Daily</ProjectEvidenceSourceLink></MemoryRouter>);
  const link = new URL(screen.getByRole("link").getAttribute("href")!, "https://fixture.invalid");
  expect(link.pathname).toBe("/reports/2026-12-29"); expect(link.searchParams.get("version")).toBe(version); expect(link.searchParams.get("selection")).toBe(anchor);
});
