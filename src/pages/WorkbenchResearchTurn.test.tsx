// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentApiError } from "./workbench-agent-contracts";
import { WorkbenchVerificationPanel } from "./WorkbenchVerificationPanel";
import { WorkbenchResearchTurn } from "./WorkbenchResearchTurn";
import { useResearchTurns, mergeTurns, type ResearchItem, type ResearchFeed } from "./workbench-research-turns";
import { WorkbenchSkillRunsApi, type StageVerification } from "./workbench-skill-runs-api";
import { skillRunPartialFixture, encodeSkillRunEvent, skillRunEventFixture } from "./workbench-skill-runs-fixtures";

afterEach(cleanup);
const ref = { runId:"r", artifactId:"a", revision:2, blockId:"b3" };
const item: ResearchItem = { ...skillRunPartialFixture, ref, runId:"r", summary:"实验限制", stage:null, state:"completed",
  createdAt:1, artifactRefs:[], nextAction:"read" };
const api = new WorkbenchSkillRunsApi({getCsrfToken: () => "csrf"});
function setup() {
  const feed = { writable:true, target:ref, options:{ signal:new AbortController().signal }, reload:vi.fn(),
    select:vi.fn(), focus:vi.fn(), record:vi.fn() } as unknown as ResearchFeed;
  return { api, feed, open:vi.fn(), canWrite:true, item };
}

it("merges duplicate frames and never rolls a revision back", () => {
  const newer = { ...item, revision:10 };
  expect(mergeTurns([item],[newer,newer,item])).toEqual([newer]);
});
it("resumes at the last durable event cursor", async () => {
  const wire = [6,7].map(seq => encodeSkillRunEvent(skillRunEventFixture("run.phase",{ phase:"causal_chain_reading" },seq,seq))).join("");
  const fetchImpl = vi.fn(async () => new Response(wire,{headers:{"Content-Type":"text/event-stream"}}));
  const client = new WorkbenchSkillRunsApi({getCsrfToken: () => "csrf"},{fetchImpl});
  const onEvent = vi.fn();
  const result = await client.streamSkillRunEvents("run-A",{lastEventId:"6",onEvent});
  expect(result.lastEventId).toBe("7");
  expect(onEvent).toHaveBeenCalledTimes(1);
});
it("clears a private question and aborts history on project change", async () => {
  const client = new WorkbenchSkillRunsApi({getCsrfToken: () => "csrf"});
  vi.spyOn(client,"researchTurns").mockResolvedValueOnce({items:[item],writable:true,cursor:null})
    .mockResolvedValue({items:[],writable:false,cursor:null});
  const invalidate = vi.fn();
  const hook = renderHook((id:string) => useResearchTurns(client,id,id,"s1",true,invalidate), { initialProps:"p1" });
  await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
  const old = hook.result.current.options.signal;
  hook.rerender("p2");
  expect(old.aborted).toBe(true);
  expect(hook.result.current.items).toEqual([]);
});
it("submits only a scoped block reference and question", async () => {
  const props = setup();
  const submit = vi.spyOn(api,"submitResearchTurn").mockResolvedValue(skillRunPartialFixture);
  render(<WorkbenchResearchTurn {...props}/>);
  fireEvent.change(screen.getByLabelText("针对引用段落提问"), {target:{value:"检验反证"}});
  fireEvent.click(screen.getByText(/提交追问/));
  await waitFor(() => expect(submit).toHaveBeenCalledWith("s1",{ref,query:"检验反证",intent:"ask",expectedRevision:2,requestKey:expect.any(String)},props.feed.options));
});
it("preserves the diff on 409, then clears it on revocation", async () => {
  const props = setup();
  vi.spyOn(api,"acceptResearchTurn").mockRejectedValue(new AgentApiError("conflict","revision_conflict",409));
  const view = render(<WorkbenchResearchTurn {...props} item={{...item, diff:{op:"replace",before:"旧文",after:"提案正文",blockId:"b3"}}}/>);
  fireEvent.click(screen.getByText("采纳新版本"));
  await screen.findByText(/已有新版本/);
  expect(screen.getByText("提案正文")).toBeTruthy();
  view.rerender(<WorkbenchResearchTurn {...props} item={{...item,state:"revoked"}}/>);
  expect(view.container.textContent).toBe("");
});
it("uses the failure style and shows individual issues", () => {
  render(<WorkbenchResearchTurn {...setup()} item={{...item,state:"failed",errorCode:"provider_error"}}/>);
  expect(screen.getByRole("alert").closest("article")?.dataset.state).toBe("failed");
  render(<WorkbenchVerificationPanel check={{finish:"stop",atoms:1,located:0,codes:[],issues:[{blockId:"b3",code:"missing_citation"}]} as unknown as StageVerification}/>);
  expect(screen.getByText(/第 3 行 · 缺少引文/)).toBeTruthy();
});

it.each(["sent_unknown", "pending", "billing_reconciliation_required"])("separates stopped execution and %s cost without a false zero", code => {
  const props = setup();
  const view = render(<WorkbenchResearchTurn {...props} item={{ ...item, state: "failed", errorCode: "stage_timeout",
    verification: { nextAction: "reconcile", finish: code } as StageVerification }}/>);
  expect(screen.getByText("执行已停止（超时）")).toBeTruthy();
  expect(screen.getByText(/费用待核销（系统不会自动重发）/)).toBeTruthy();
  expect(screen.getByText(/仅完整成稿支持逐段定点修订/)).toBeTruthy();
  expect(screen.queryByLabelText("针对引用段落提问")).toBeNull();
  expect(view.container.textContent).not.toContain("$0");
});
