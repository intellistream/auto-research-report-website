// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentApiError } from "./workbench-agent-contracts";
import { WorkbenchVerificationPanel } from "./WorkbenchVerificationPanel";
import { WorkbenchResearchTurn } from "./WorkbenchResearchTurn";
import { useResearchTurns, mergeTurns, type ResearchItem, type ResearchFeed, type HistoryPage } from "./workbench-research-turns";
import { WorkbenchSkillRunsApi, type StageVerification } from "./workbench-skill-runs-api";
import { skillRunPartialFixture, encodeSkillRunEvent, skillRunEventFixture } from "./workbench-skill-runs-fixtures";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const ref = { runId:"r", artifactId:"a", revision:2, blockId:"b3" };
const item: ResearchItem = { ...skillRunPartialFixture, ref, runId:"r", summary:"实验限制", stage:null, state:"completed",
  createdAt:1, artifactRefs:[], nextAction:"read" };
const api = new WorkbenchSkillRunsApi({getCsrfToken: () => "csrf"});
function setup() {
  const feed = { writable:true, target:ref, options:{ signal:new AbortController().signal }, reload:vi.fn(),
    select:vi.fn(), focus:vi.fn(), record:vi.fn(), accepted:vi.fn() } as unknown as ResearchFeed;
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
it.each(["ask", "challenge", "revise", "append_ablation"] as const)("submits %s with only a scoped block reference and question", async intent => {
  const props = setup();
  const submit = vi.spyOn(api,"submitResearchTurn").mockResolvedValue(skillRunPartialFixture);
  render(<WorkbenchResearchTurn {...props}/>);
  fireEvent.change(screen.getByLabelText("研究操作"), {target:{value:intent}});
  fireEvent.change(screen.getByLabelText("针对引用段落提问"), {target:{value:"检验反证"}});
  fireEvent.click(screen.getByRole("button", {name:/提交.+（可能计费）/}));
  await waitFor(() => expect(submit).toHaveBeenCalledWith("s1",{ref,query:"检验反证",intent,expectedRevision:2,requestKey:expect.any(String)},props.feed.options));
});
it("preserves the diff on 409, then clears it on revocation", async () => {
  const props = setup();
  vi.spyOn(api,"acceptResearchTurn").mockRejectedValue(new AgentApiError("conflict","revision_conflict",409));
  const view = render(<WorkbenchResearchTurn {...props} item={{...item, intent:"revise", diff:{op:"replace",before:"旧文",after:"提案正文",blockId:"b3"}}}/>);
  fireEvent.click(screen.getByText("采纳新版本"));
  await screen.findByText(/已有新版本/);
  expect(screen.getByText("提案正文")).toBeTruthy();
  view.rerender(<WorkbenchResearchTurn {...props} item={{...item,state:"revoked"}}/>);
  expect(view.container.textContent).toBe("");
});

it("shows distinct skills and the original question without reading artifact bodies", () => {
  const props = setup();
  const read = vi.spyOn(api, "getSkillArtifact");
  const skills = ["paper_reading", "problem_definition", "method_design", "review_diagnosis"] as const;
  const names = ["精读论文", "定义问题", "设计方法", "审稿诊断"];
  const view = render(<>{skills.map((skillKey, index) => <WorkbenchResearchTurn {...props} key={skillKey}
    item={{...item, skillKey, runId:`skill-${index}`, summary:`原问题 ${index}`, createdAt:1798347600,
      artifactRefs:[{id:"a",revision:1,kind:"reading_note",state:"ready"},
        {id:"b",revision:1,kind:"ppt_outline",state:"partial"}, {id:"c",revision:1,kind:"review",state:"revoked"}]}}/>)}</>);
  const cards = [...view.container.querySelectorAll("article")];
  cards.forEach((card, index) => {
    expect(within(card).getByText(names[index])).toBeTruthy();
    expect(within(card).getByText(`原问题 ${index}`)).toBeTruthy();
    expect(within(card).getByText("已完成")).toBeTruthy();
    expect(within(card).getByText("2 项产物（1 项待完善）")).toBeTruthy();
    expect(card.querySelector("time")?.dateTime).toBe(new Date(1798347600 * 1000).toISOString());
    expect(card.querySelector("svg[aria-hidden=true]")).toBeTruthy();
    expect(card.textContent).not.toContain("研究结论");
  });
  fireEvent.click(within(cards[2]).getByRole("button", {name:"查看成果"}));
  expect(props.feed.focus).toHaveBeenCalledWith("skill-2");
  expect(props.open).toHaveBeenCalledTimes(1);
  expect(read).not.toHaveBeenCalled();
});

it("falls back for an unknown skill and omits an unavailable timestamp", () => {
  const view = render(<WorkbenchResearchTurn {...setup()} item={{...item, skillKey:"future_skill" as ResearchItem["skillKey"], createdAt:NaN}}/>);
  expect(screen.getByText("研究任务")).toBeTruthy();
  expect(screen.getByText("尚无产物")).toBeTruthy();
  expect(view.container.querySelector("time")).toBeNull();
  expect(view.container.textContent).not.toContain("future_skill");
});

it.each([["queued", "排队中"], ["running", "运行中"], ["partial", "部分完成"], ["failed", "失败"], ["cancelled", "已取消"]] as const)("preserves the %s state on a skill card", (state, label) => {
  render(<WorkbenchResearchTurn {...setup()} item={{...item, state}}/>);
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByText("已完成")).toBeNull();
});

it("uses a focusable native disclosure for the supplied excerpt and resets it for another task", () => {
  const props = setup();
  const summary = "请核对以下原文与实验条件。".repeat(10) + "\n最后一行必须能读到。";
  const view = render(<WorkbenchResearchTurn {...props} item={{...item, summary}}/>);
  const disclosure = view.container.querySelector("details")!;
  const control = disclosure.querySelector("summary")!;
  expect(disclosure.open).toBe(false);
  expect(control.textContent).not.toContain("最后一行必须能读到");
  control.focus();
  expect(document.activeElement).toBe(control);
  fireEvent.click(control);
  expect(disclosure.open).toBe(true);
  expect(screen.getByLabelText("原问题节选").textContent).toBe(summary);
  fireEvent.click(control);
  expect(disclosure.open).toBe(false);
  fireEvent.click(control);
  view.rerender(<WorkbenchResearchTurn {...props} item={{...item, runId:"another", summary:"另一条任务".repeat(30)}}/>);
  expect(view.container.querySelector("details")?.open).toBe(false);
  expect(view.container.textContent).not.toContain("最后一行必须能读到");
  view.rerender(<WorkbenchResearchTurn {...props} item={{...item, summary, state:"revoked"}}/>);
  expect(view.container.textContent).toBe("");
});

it.each([["ask", "追问", "答复"], ["challenge", "质疑", "答复"], ["revise", "修订", "成果"], ["append_ablation", "追加消融", "成果"]] as const)("keeps the %s operation separate from its skill", (intent, label, output) => {
  render(<WorkbenchResearchTurn {...setup()} item={{...item, intent, answer:"针对原文的答复", spanIds:["span-1"]}}/>);
  expect(screen.getByText(`${label} · 已完成`)).toBeTruthy();
  expect(screen.getByText("针对原文的答复")).toBeTruthy();
  expect(screen.getByText(/依据已授权原文 1 段/)).toBeTruthy();
  expect(screen.getByRole("button", {name:`查看${output}`})).toBeTruthy();
  expect(screen.queryByText("精读论文")).toBeNull();
});

it("accepts a revision using the original revision and retains the accepted result", async () => {
  const props = setup();
  const accept = vi.spyOn(api,"acceptResearchTurn").mockResolvedValue(undefined);
  const proposal = {...item, intent:"revise" as const, diff:{op:"replace" as const,before:"原论点",after:"修订论点",blockId:"b3"}};
  const view = render(<WorkbenchResearchTurn {...props} item={proposal}/>);
  fireEvent.click(screen.getByText("采纳新版本"));
  await waitFor(() => expect(props.feed.accepted).toHaveBeenCalledWith(item.runId));
  expect(accept).toHaveBeenCalledWith(item.runId,{expectedRevision:2,requestKey:expect.any(String)},props.feed.options);
  view.rerender(<WorkbenchResearchTurn {...props} item={{...proposal, accepted:"accepted"}}/>);
  expect(screen.getByText("已采纳新版本")).toBeTruthy();
  expect(screen.queryByRole("button", {name:"采纳新版本"})).toBeNull();
  expect(screen.getByText("修订论点")).toBeTruthy();
});

it("removes an expanded private question when the project history changes", async () => {
  const props = setup();
  const summary = "只属于项目一的私人原问题".repeat(12);
  vi.spyOn(api,"researchTurns").mockResolvedValueOnce({items:[{...item,summary}],writable:true,cursor:null})
    .mockResolvedValue({items:[],writable:false,cursor:null});
  const invalidate = vi.fn();
  function Project({ id }: { id:string }) {
    const feed = useResearchTurns(api,id,id,"s1",true,invalidate);
    return <>{feed.items.map(row => <WorkbenchResearchTurn {...props} key={row.runId} item={row} feed={feed}/>)}</>;
  }
  const view = render(<Project id="p1"/>);
  await screen.findByLabelText("原问题节选");
  fireEvent.click(view.container.querySelector("summary")!);
  expect(view.container.querySelector("details")?.open).toBe(true);
  view.rerender(<Project id="p2"/>);
  expect(view.container.textContent).not.toContain("只属于项目一");
  expect(view.container.querySelector("details")).toBeNull();
});

it("shows a short normalized question in its own visible element without a disclosure", () => {
  const view = render(<WorkbenchResearchTurn {...setup()} item={{...item, summary:"  分析长上下文\n "}}/>);
  const question = screen.getByText("分析长上下文", {exact:true});
  expect(question.tagName).toBe("SPAN");
  expect(question.textContent).toBe("分析长上下文");
  expect(question.closest("details")).toBeNull();
  expect(view.container.querySelector("summary")).toBeNull();
  expect(view.container.textContent).not.toContain("可能已截断");
});

it.each(["问".repeat(120), "🚀".repeat(120), "e\u0301".repeat(60)])("never promises completeness at the 120-code-point history limit", summary => {
  const view = render(<WorkbenchResearchTurn {...setup()} item={{...item,summary}}/>);
  expect(screen.getByText(/历史接口最多返回前 120 字.*可能已截断/)).toBeTruthy();
  if (view.container.querySelector("summary")) {
    fireEvent.click(view.container.querySelector("summary")!);
    expect(screen.getByLabelText("原问题节选").textContent).toBe(summary);
  }
  expect(view.container.querySelector('[aria-label="完整原问题"]')).toBeNull();
  expect(view.container.textContent).not.toContain("完整原问题");
});

it.each([null, undefined, 42, {}, " \n "])("renders an unavailable question safely for %s", summary => {
  const props = setup();
  const invalid = {...item,summary} as unknown as ResearchItem;
  const view = render(<WorkbenchResearchTurn {...props} item={invalid}/>);
  expect(screen.getByText("问题未提供")).toBeTruthy();
  expect(view.container.querySelector("summary")).toBeNull();
  view.rerender(<WorkbenchResearchTurn {...props} item={{...invalid,intent:"ask"}}/>);
  expect(screen.getByText("问题未提供")).toBeTruthy();
});

it.each([null, undefined, 42, {}, [null], [{}], [42], [{state:"invalid"}]])("distinguishes unknown artifact data %s from an empty index", artifactRefs => {
  const props = setup();
  const view = render(<WorkbenchResearchTurn {...props} item={{...item,artifactRefs} as unknown as ResearchItem}/>);
  expect(screen.getByText("产物状态待同步")).toBeTruthy();
  expect(screen.queryByText("尚无产物")).toBeNull();
  view.rerender(<WorkbenchResearchTurn {...props} item={{...item,artifactRefs:[]}}/>);
  expect(screen.getByText("尚无产物")).toBeTruthy();
});

it("replaces provisional metadata with authoritative history without rolling execution state back", async () => {
  const props = setup();
  let finish!: (page:HistoryPage) => void;
  vi.spyOn(api,"researchTurns").mockResolvedValueOnce({items:[],writable:true,cursor:null})
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const invalidate = vi.fn();
  let feed!: ResearchFeed;
  function Task() {
    feed = useResearchTurns(api,"p1","p1","s1",true,invalidate);
    return <>{feed.items.map(row => <WorkbenchResearchTurn {...props} key={row.runId} item={row} feed={feed}/>)}</>;
  }
  const view = render(<Task/>);
  await waitFor(() => expect(feed.writable).toBe(true));
  act(() => feed.record({...skillRunPartialFixture,workflowVersion:"research-v2",id:item.runId,revision:3,state:"running"}));
  expect(screen.getByText("正在同步任务详情…")).toBeTruthy();
  expect(feed.items[0]).toMatchObject({provisional:true,summary:"",createdAt:0});
  expect(view.container.textContent).not.toContain("科研分析");
  expect(view.container.querySelector("time")).toBeNull();
  let reload!: Promise<void>;
  act(() => { reload = feed.reload(); });
  await act(async () => {
    finish({items:[{...item,revision:2,summary:"来自历史的真实任务",createdAt:1798347600}],writable:true,cursor:null});
    await reload;
  });
  expect(screen.queryByText("正在同步任务详情…")).toBeNull();
  expect(screen.getByText("来自历史的真实任务", {exact:true})).toBeTruthy();
  expect(view.container.querySelector("time")?.dateTime).toBe(new Date(1798347600 * 1000).toISOString());
  expect(feed.items[0]).toMatchObject({provisional:false,revision:3,state:"running"});
  act(() => feed.record({...skillRunPartialFixture,workflowVersion:"research-v2",id:item.runId,revision:4,state:"completed"}));
  expect(screen.getByText("来自历史的真实任务", {exact:true})).toBeTruthy();
  expect(feed.items[0].provisional).toBe(false);
});

it("accepts history at the same provisional revision and preserves authoritative metadata on later frames", () => {
  const provisional = {...item,summary:"",createdAt:0,provisional:true};
  expect(mergeTurns([provisional],[item])).toEqual([item]);
  expect(mergeTurns([item],[{...provisional,revision:item.revision+1}])[0]).toMatchObject({
    revision:item.revision+1,summary:item.summary,createdAt:item.createdAt,provisional:false,
  });
});

it.each(["sent_unknown", "pending", "billing_reconciliation_required"])("keeps the %s billing warning on an ordinary skill card", errorCode => {
  const view = render(<WorkbenchResearchTurn {...setup()} item={{...item,errorCode}}/>);
  expect(screen.getByRole("alert").textContent).toContain("实际费用暂未知");
  expect(view.container.textContent).not.toContain("$0");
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

it.each([
  {intent:"revise" as const, title:"修订 · 已完成"},
  {intent:"follow_up" as const, title:"追问 · 已完成"},
  {intent:"ask" as const, title:"追问 · 已完成"},
  {intent:undefined, title:"精读论文"},
])("hydrates late $intent history identity without restoring old execution data", async ({intent,title}) => {
  const props = setup();
  let finish!: (page:HistoryPage) => void;
  vi.spyOn(api,"researchTurns").mockResolvedValueOnce({items:[],writable:true,cursor:null})
    .mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
  const invalidate = vi.fn();
  let feed!: ResearchFeed;
  function Task() {
    feed = useResearchTurns(api,"p1","p1","s1",true,invalidate);
    return <>{feed.items.map(row => <WorkbenchResearchTurn {...props} key={row.runId} item={row} feed={feed}/>)}</>;
  }
  const view = render(<Task/>);
  await waitFor(() => expect(feed.writable).toBe(true));
  const artifacts = [{id:"live-output",revision:3,kind:"reading_note" as const,state:"ready" as const}];
  for (const revision of [1,2,3]) act(() => feed.record({...skillRunPartialFixture,
    id:item.runId,workflowVersion:"research-v2",revision,state:revision===3 ? "completed" : "running",
    phase:"live",errorCode:null,artifacts}));
  expect(feed.items[0]).toMatchObject({revision:3,state:"completed",stage:"live",provisional:true});
  let reload!: Promise<void>;
  act(() => {reload=feed.reload();});
  await act(async () => {
    finish({items:[{...item,revision:2,state:"running",stage:"old-phase",intent,ref:intent ? ref : undefined,
      spanIds:intent ? ["creation-span"] : [],summary:"历史中的操作问题",createdAt:99,
      artifactRefs:[{id:"old-output",revision:2,kind:"reading_note",state:"partial"}],
      diff:{op:"replace",blockId:"b3",before:"旧底稿",after:"旧版提案"},accepted:"old-accepted",
      answer:"旧版答复",errorCode:"old-error",nextAction:"retry",recheck:["old-issue"],
      verification:{finish:"timeout"} as StageVerification, successors:{old:{runId:"old",revision:2}},anchors:{old:[]}}],writable:true,cursor:null});
    await reload;
  });
  const merged = feed.items[0];
  expect(merged).toMatchObject({revision:3,state:"completed",stage:"live",provisional:false,
    summary:"历史中的操作问题",createdAt:99,errorCode:null,nextAction:"read",artifactRefs:artifacts});
  expect(merged.intent).toBe(intent);
  expect(merged.ref).toEqual(intent ? ref : undefined);
  expect(merged.spanIds).toEqual(intent ? ["creation-span"] : []);
  for (const key of ["diff","accepted","answer","verification","recheck","successors","anchors"] as const)
    expect(merged[key]).toBeUndefined();
  expect(screen.getByText(title,{exact:true})).toBeTruthy();
  if (intent) {
    expect(screen.queryByText("精读论文",{exact:true})).toBeNull();
    expect(screen.queryByLabelText("针对引用段落提问")).toBeNull();
    expect(screen.getByRole("button",{name:intent==="revise" ? "查看成果" : "查看答复"})).toBeTruthy();
  }
  expect(view.container.textContent).not.toContain("旧版提案");
  expect(view.container.textContent).not.toContain("旧版答复");
});

it("fills missing identity on a non-provisional live row without replacing existing identity or proposal data", () => {
  const history: ResearchItem = {...item,revision:2,intent:"revise",spanIds:["history-span"],summary:"历史问题",createdAt:99,
    diff:{op:"replace",blockId:"b3",before:"旧原文",after:"旧提案"},accepted:"old",state:"running",stage:"old"};
  const live: ResearchItem = {...item,revision:3,intent:undefined,ref:undefined,spanIds:undefined,provisional:false,
    summary:"较新问题",createdAt:100,state:"completed",stage:"live",
    diff:{op:"insert",blockId:"b4",before:"新原文",after:"新提案"},accepted:"live-accepted"};
  const result = mergeTurns([live],[history])[0];
  expect(result).toMatchObject({...live,intent:"revise",ref,spanIds:["history-span"]});
  const identified: ResearchItem = {...live,intent:"ask",ref:{...ref,blockId:"b9"},spanIds:["live-span"]};
  expect(mergeTurns([identified],[history])[0]).toMatchObject(identified);
});

it.each(["projectId","sessionId","skillKey"] as const)("does not hydrate private metadata across a different %s", field => {
  const live: ResearchItem = {...item,revision:3,provisional:true,summary:"",createdAt:0,ref:undefined};
  const foreign = {...item,revision:2,intent:"revise",[field]:"other-scope",summary:"foreign private question"} as ResearchItem;
  expect(mergeTurns([live],[foreign])).toEqual([live]);
});

function nonProvisionalTurnFixtures() {
  const history: ResearchItem = {...item,revision:2,state:"running",stage:"old-stage",intent:"revise",ref,spanIds:["source-span"],
    summary:"权威修订问题",createdAt:99,errorCode:"old-error",nextAction:"retry",
    artifactRefs:[{id:"old-output",revision:2,kind:"reading_note",state:"partial"}],
    diff:{op:"replace",blockId:"b3",before:"旧原文",after:"旧提案"},accepted:"old-accepted",answer:"旧答复",
    verification:{finish:"timeout"} as StageVerification,recheck:["old-issue"],successors:{old:{runId:"old",revision:2}},anchors:{old:[]}};
  const latest: ResearchItem = {...item,revision:3,state:"completed",stage:"live",provisional:false,
    intent:undefined,ref:undefined,spanIds:undefined,summary:"较新问题",createdAt:100,errorCode:null,nextAction:"read",
    artifactRefs:[{id:"live-output",revision:3,kind:"reading_note",state:"ready"}]};
  return {history,latest};
}

it.each([false,true])("fills non-provisional identity in either argument order, reversed=%s", reversed => {
  const {history,latest} = nonProvisionalTurnFixtures();
  const merged = (reversed ? mergeTurns([latest],[history]) : mergeTurns([history],[latest]))[0];
  expect(merged).toMatchObject({...latest,intent:"revise",ref,spanIds:["source-span"]});
  expect(merged.revision).toBe(3);
  expect(merged.state).toBe("completed");
  expect(merged.artifactRefs).toBe(latest.artifactRefs);
  for (const field of ["diff","accepted","answer","verification","recheck","successors","anchors"] as const)
    expect(merged[field]).toBeUndefined();
  const complete = {...latest,intent:"ask" as const,ref:{...ref,blockId:"b9"},spanIds:["new-span"]};
  expect((reversed ? mergeTurns([complete],[history]) : mergeTurns([history],[complete]))[0]).toBe(complete);
});

it.each([false,true])("fills only empty question and zero time placeholders, reversed=%s", reversed => {
  const {history,latest} = nonProvisionalTurnFixtures();
  const missing = {...latest,summary:"",createdAt:0};
  const merged = (reversed ? mergeTurns([missing],[history]) : mergeTurns([history],[missing]))[0];
  expect(merged).toMatchObject({summary:history.summary,createdAt:history.createdAt,intent:history.intent,ref,revision:3});
  const provisional = {...latest,provisional:true,intent:"ask" as const,ref:{...ref,blockId:"b9"},spanIds:["new-span"]};
  expect((reversed ? mergeTurns([provisional],[history]) : mergeTurns([history],[provisional]))[0])
    .toEqual({...provisional,provisional:false});
});

it("retains the existing incoming-record preference for an equal revision", () => {
  const {history,latest} = nonProvisionalTurnFixtures();
  const incoming = {...latest,intent:"ask" as const,ref,spanIds:["incoming"]};
  expect(mergeTurns([{...history,revision:3}],[incoming])[0]).toBe(incoming);
});

it("hydrates operation identity through two real reloads without treating an unaccepted revision as an ordinary task", async () => {
  const props = setup();
  const {history,latest} = nonProvisionalTurnFixtures();
  vi.spyOn(api,"researchTurns").mockResolvedValueOnce({items:[],writable:true,cursor:null})
    .mockResolvedValueOnce({items:[latest],writable:true,cursor:null})
    .mockResolvedValueOnce({items:[history],writable:true,cursor:null});
  const invalidate = vi.fn();
  let feed!: ResearchFeed;
  function Task() {
    feed = useResearchTurns(api,"p1","p1","s1",true,invalidate);
    return <>{feed.items.map(row => <WorkbenchResearchTurn {...props} key={row.runId} item={row} feed={feed}/>)}</>;
  }
  const view = render(<Task/>);
  await waitFor(() => expect(feed.writable).toBe(true));
  await act(async () => {await feed.reload();});
  expect(feed.items[0]).toBe(latest);
  expect(screen.getByText("精读论文",{exact:true})).toBeTruthy();
  await act(async () => {await feed.reload();});
  const merged = feed.items[0];
  expect(merged).toMatchObject({...latest,intent:"revise",ref,spanIds:["source-span"]});
  expect(merged.diff).toBeUndefined();
  expect(merged.accepted).toBeUndefined();
  expect(!merged.intent).toBe(false);
  expect(merged.accepted === latest.artifactRefs[0].id).toBe(false);
  expect(screen.getByText("修订 · 已完成",{exact:true})).toBeTruthy();
  expect(screen.queryByText("精读论文",{exact:true})).toBeNull();
  expect(view.container.textContent).not.toContain("旧提案");
  expect(view.container.textContent).not.toContain("旧答复");
});

it.each(["skillKey","projectId","sessionId"] as const)("rejects conflicting %s frames before reusing authoritative identity", async field => {
  const {history} = nonProvisionalTurnFixtures();
  vi.spyOn(api,"researchTurns").mockResolvedValue({items:[history],writable:true,cursor:null});
  const invalidate = vi.fn();
  const hook = renderHook(() => useResearchTurns(api,"p1","p1","s1",true,invalidate));
  await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
  const prior = hook.result.current.items;
  const frame = {...skillRunPartialFixture,id:history.runId,workflowVersion:"research-v2",revision:4,
    state:"completed" as const,skillKey:"paper_reading" as const,phase:"fresh",errorCode:null};
  const conflicting = {...frame,[field]:field==="skillKey" ? "method_design" : "other-scope"};
  act(() => hook.result.current.record(conflicting));
  expect(hook.result.current.items).toBe(prior);
  expect(hook.result.current.items[0]).toBe(history);
  expect(hook.result.current.items[0]).toMatchObject({skillKey:"paper_reading",summary:history.summary,intent:"revise",ref,spanIds:history.spanIds});
  act(() => hook.result.current.record(frame));
  expect(hook.result.current.items).toHaveLength(1);
  expect(hook.result.current.items[0]).toMatchObject({revision:4,state:"completed",stage:"fresh",skillKey:"paper_reading",
    summary:history.summary,intent:"revise",ref,spanIds:history.spanIds});
});

it.each(["skillKey","projectId","sessionId"] as const)("never copies fields across a conflicting %s in either merge order", field => {
  const {history,latest} = nonProvisionalTurnFixtures();
  const foreign = {...latest,summary:"",createdAt:0,[field]:field==="skillKey" ? "method_design" : "other-scope"} as ResearchItem;
  expect(mergeTurns([history],[foreign])[0]).toBe(foreign);
  expect(mergeTurns([foreign],[history])[0]).toBe(foreign);
  expect(foreign.intent).toBeUndefined();
  expect(foreign.ref).toBeUndefined();
  expect(foreign.spanIds).toBeUndefined();
});
