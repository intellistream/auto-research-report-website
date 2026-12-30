// @vitest-environment jsdom
import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ResearchItem } from "./workbench-research-turns";
import type { useWorkbenchNatureSkills as UseSkills } from "./workbench-nature-skills";

function gate() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let turn: ReturnType<typeof gate>, judgments: ReturnType<typeof gate>;
let useSkills: typeof UseSkills;
let rows: Record<string, ResearchItem[]>;
const loads = { turn: vi.fn(), judgments: vi.fn() }, mounted = vi.fn(), opened = vi.fn();
const auth = { getCsrfToken: () => "fixture" };
const item = (sessionId: string) => ({ sessionId, projectId: sessionId, runId: sessionId, summary: sessionId }) as ResearchItem;

beforeEach(async () => {
  vi.resetModules(); vi.clearAllMocks();
  turn = gate(); judgments = gate(); rows = {};
  vi.doMock("./workbench-project-pages", () => ({ useProjectPages: () => ({ loading: false, unverified: false }) }));
  vi.doMock("./workbench-research-turns", () => ({ useResearchTurns: (_api: unknown, _scope: string, _project: string, session: string) => ({
    items: rows[session] ?? [], options: { signal: new AbortController().signal }, focus: vi.fn(),
  }) }));
  vi.doMock("./WorkbenchResearchTurn", async () => {
    loads.turn(); await turn.promise;
    return { WorkbenchResearchTurn: ({ item, open }: { item: ResearchItem; open: () => void }) => {
      useEffect(() => { mounted(item.sessionId); }, [item.sessionId]);
      return <button onClick={open}>{item.summary}</button>;
    } };
  });
  vi.doMock("./WorkbenchSkillJudgments", async () => {
    loads.judgments(); await judgments.promise;
    return { JudgmentSummary: () => <span>项目判断摘要</span>, SkillJudgmentPicker: () => <button>选择项目判断</button> };
  });
  useSkills = (await import("./workbench-nature-skills")).useWorkbenchNatureSkills;
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function Workspace({ project = "p1", session = "s1", skill = false }: { project?: string; session?: string; skill?: boolean }) {
  const [text, setText] = useState("保留草稿");
  const result = useSkills({ auth, projectId: project, sessionId: session, authzEpoch: "owner", catalog: [],
    draft: { text, selectedSkill: skill ? "paper_reading" : null, references: [] },
    available: true, canWrite: true, recoveryReady: true, ensureSession: vi.fn(), request: vi.fn(),
    onInvalidated: vi.fn(), onChooseFiles: vi.fn(), onRemoveFile: vi.fn(), onOpenHistory: () => opened(session),
    onSubmitting: () => true, onSettled: vi.fn(),
  });
  return <><textarea aria-label="草稿" value={text} onChange={e => setText(e.target.value)} />
    {result.researchTurns}{result.manifestCard}</>;
}
const view = (props: Parameters<typeof Workspace>[0] = {}) => <MemoryRouter><Workspace {...props} /></MemoryRouter>;

it("does not evaluate optional renderers for an empty workspace", async () => {
  render(view());
  await act(async () => {});
  expect(loads.turn).not.toHaveBeenCalled(); expect(loads.judgments).not.toHaveBeenCalled();
});

it("loads a research card only when present and keeps the composer editable while loading", async () => {
  rows.s1 = [item("s1")];
  render(view());
  await screen.findByText("正在读取研究任务");
  fireEvent.change(screen.getByLabelText("草稿"), { target: { value: "加载时继续写" } });
  expect(mounted).not.toHaveBeenCalled();
  await act(async () => turn.resolve());
  fireEvent.click(await screen.findByRole("button", { name: "s1" }));
  expect(opened).toHaveBeenCalledTimes(1);
  expect(screen.getByDisplayValue("加载时继续写")).toBeTruthy();
  expect(loads.judgments).not.toHaveBeenCalled();
});

it("loads project judgment controls after choosing a research skill", async () => {
  const app = render(view());
  app.rerender(view({ skill: true }));
  await screen.findByText("正在读取项目判断");
  await act(async () => judgments.resolve());
  await screen.findByRole("button", { name: "选择项目判断" });
  expect(loads.judgments).toHaveBeenCalledTimes(1); expect(loads.turn).not.toHaveBeenCalled();
});

it.each(["turn", "judgments"] as const)("contains a failed %s import without losing the draft", async kind => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  if (kind === "turn") rows.s1 = [item("s1")];
  render(view({ skill: kind === "judgments" }));
  await screen.findByText(kind === "turn" ? "正在读取研究任务" : "正在读取项目判断");
  fireEvent.change(screen.getByLabelText("草稿"), { target: { value: "失败后保留" } });
  await act(async () => (kind === "turn" ? turn : judgments).reject(new Error("chunk unavailable")));
  await screen.findByRole("button", { name: "重新加载网页" });
  expect(screen.getByDisplayValue("失败后保留")).toBeTruthy();
  expect(opened).not.toHaveBeenCalled();
});

it.each(["p1", "p2"])("discards the suspended old session when moving to project %s", async project => {
  rows.s1 = [item("s1")]; rows.s2 = [item("s2")];
  const app = render(view());
  await screen.findByText("正在读取研究任务");
  app.rerender(view({ project, session: "s2" }));
  await act(async () => turn.resolve());
  fireEvent.click(await screen.findByRole("button", { name: "s2" }));
  expect(screen.queryByRole("button", { name: "s1" })).toBeNull();
  expect(mounted.mock.calls).toEqual([["s2"]]); expect(opened.mock.calls).toEqual([["s2"]]);
});

it("does not mount a renderer whose workspace unmounted during the import", async () => {
  rows.s1 = [item("s1")];
  const app = render(view());
  await screen.findByText("正在读取研究任务");
  app.unmount();
  await act(async () => turn.resolve());
  expect(mounted).not.toHaveBeenCalled(); expect(opened).not.toHaveBeenCalled();
});
