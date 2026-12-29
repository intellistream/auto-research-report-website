// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchResearchArtifactsPanel } from "./WorkbenchResearchArtifactsPanel";
import { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import { WorkbenchProjectJudgmentsApi } from "./workbench-project-judgments-api";
import { WorkbenchSkillRunsApi } from "./workbench-skill-runs-api";
import { AgentApiError } from "./workbench-agent-contracts";
import { JudgmentSourceLink } from "./WorkbenchJudgmentSourceLink";
import { readJudgmentProjection, type JudgmentProjection } from "./workbench-judgment-projection";
import { researchArtifactsFixture as data } from "./workbench-skill-runs-fixtures";

afterEach(cleanup);
const auth = { getCsrfToken: () => "csrf", currentAuthEpoch: () => 1 };
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
const projection = (): JudgmentProjection => structuredClone({ cards: [...data.judgments], evidence: [...data.evidence], matrix: data.matrix! });
const card = data.judgments[0];

describe("complete judgment project reads", () => {
  function clients(respond: (url: URL) => Response) {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async path => respond(new URL(String(path), "https://offline.test")));
    return { fetchImpl, evidence: new WorkbenchProjectEvidenceApi(auth, { fetchImpl }), judgments: new WorkbenchProjectJudgmentsApi(auth, { fetchImpl }) };
  }
  it("reads every evidence, judgment and matrix page without history or selection filters", async () => {
    const api = clients(url => {
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      if (url.pathname.endsWith("/evidence")) return json({ items: [data.evidence[cursor]], nextCursor: cursor < 2 ? String(cursor + 1) : null });
      if (url.pathname.endsWith("/judgments")) return json({ items: [{ ...card, id: cursor ? "second" : card.id, mechanismKey: cursor ? "EP" : card.mechanismKey,
        supportingEvidenceIds: cursor ? [] : card.supportingEvidenceIds }], nextCursor: cursor ? null : "1" });
      return json({ ...data.matrix, items: [data.matrix!.items[cursor]], nextCursor: cursor ? null : "1" });
    });
    const result = await readJudgmentProjection(api, "p1", new AbortController().signal);
    expect(result.cards).toHaveLength(2); expect(result.evidence).toHaveLength(3); expect(result.matrix.items).toHaveLength(2);
    expect(result.matrix.nextCursor).toBeNull(); expect(api.fetchImpl).toHaveBeenCalledTimes(7);
    for (const [path] of api.fetchImpl.mock.calls) {
      const url = new URL(String(path), "https://offline.test");
      expect(url.searchParams.has("includeHistory")).toBe(false);
      expect(url.searchParams.has("evidenceIds")).toBe(false);
    }
  });
  it.each(["missing pin", "stale revision", "repeated cursor"])("rejects %s instead of publishing a partial writable view", async mode => {
    const api = clients(url => {
      if (url.pathname.endsWith("/evidence")) return json({ items: mode === "missing pin" ? [] : data.evidence, nextCursor: null });
      if (url.pathname.endsWith("/judgments")) return json({ items: [card], nextCursor: null });
      return json({ ...data.matrix, items: data.matrix!.items.map(entry => ({ ...entry,
        judgmentRevision: mode === "stale revision" ? card.revision + 1 : entry.judgmentRevision })),
        nextCursor: mode === "repeated cursor" ? "same" : null });
    });
    await expect(readJudgmentProjection(api, "p1", new AbortController().signal)).rejects.toThrow();
  });
  it("continues through an empty matrix page when the card cursor advances", async () => {
    const api = clients(url => {
      if (url.pathname.endsWith("/evidence")) return json({ items: data.evidence, nextCursor: null });
      if (url.pathname.endsWith("/judgments")) return json({ items: [card], nextCursor: null });
      return json({ ...data.matrix, items: url.searchParams.has("cursor") ? data.matrix!.items : [], nextCursor: url.searchParams.has("cursor") ? null : "next-card-window" });
    });
    const value = await readJudgmentProjection(api, "p1", new AbortController().signal);
    expect(value.matrix.items).toEqual(data.matrix!.items);
  });
});

describe("shared judgment and matrix integration", () => {
  function setup(loadProjection = vi.fn().mockResolvedValue(projection()), save = vi.fn().mockResolvedValue(undefined)) {
    const onOriginal = vi.fn();
    const actions = { verifySource: vi.fn().mockResolvedValue(undefined), loadProjection, onSave: save, onDelete: vi.fn() };
    const props = { projectId: "p1", authzEpoch: 1, revocationEpoch: 0, judgmentScopeKey: "owner-A/session-1", canWrite: true,
      data: { ...data, runIds: [] }, skillRunsApi: new WorkbenchSkillRunsApi(auth), judgmentActions: actions, onOriginal };
    const view = render(<WorkbenchResearchArtifactsPanel {...props} />);
    return { ...view, props, loadProjection, save, onOriginal };
  }
  async function visit() {
    fireEvent.click(screen.getByRole("tab", { name: "项目资料" }));
    await screen.findByRole("button", { name: "修订" });
  }
  async function read() {
    fireEvent.click(screen.getByRole("button", { name: "读取判断关系" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(false));
  }
  it("keeps editing disabled until the complete projection arrives, then edits an existing unknown relationship", async () => {
    let resolve!: (value: JudgmentProjection) => void;
    setup(vi.fn().mockImplementation(() => new Promise(done => { resolve = done; })));
    await visit();
    expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "读取判断关系" }));
    expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => resolve(projection()));
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect((screen.getByRole("textbox", { name: /未知原因/ }) as HTMLTextAreaElement).value).toBe(data.matrix!.items[1].unknownReason);
  });
  it.each(["partial", "foreign"])("keeps %s projection read-only", async mode => {
    const value = projection();
    if (mode === "partial") value.matrix.nextCursor = "next";
    else value.evidence[0].projectId = "another-project";
    setup(vi.fn().mockResolvedValue(value)); await visit();
    fireEvent.click(screen.getByRole("button", { name: "读取判断关系" }));
    await screen.findByRole("alert");
    expect((screen.getByRole("button", { name: "修订" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("textbox", { name: "判断内容" })).toBeNull();
  });
  it("retains the same textarea through a 409 and a newer server revision, including both view switches", async () => {
    let value = projection();
    const load = vi.fn().mockImplementation(async () => value);
    const save = vi.fn().mockImplementation(async () => {
      value = projection(); value.cards[0].revision++;
      value.cards[0].claim = "new server claim";
      value.matrix.items = value.matrix.items.map(entry => ({ ...entry, judgmentRevision: value.cards[0].revision }));
      throw new AgentApiError("Conflict", "version_conflict", 409);
    });
    setup(load, save); await visit(); await read();
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    const textarea = screen.getByRole("textbox", { name: "判断内容" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "keep my conflict draft" } });
    fireEvent.click(screen.getByRole("button", { name: "保存草稿" }));
    await screen.findByRole("button", { name: "放弃草稿并载入新修订" });
    expect(screen.getByRole("textbox", { name: "判断内容" })).toBe(textarea);
    expect(textarea.value).toBe("keep my conflict draft"); expect(save.mock.calls[0][2]).toBe(card.revision);
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
    expect(screen.getByRole("textbox", { name: "判断内容" })).toBe(textarea);
    fireEvent.click(screen.getByRole("button", { name: "查看原稿" })); fireEvent.click(screen.getByRole("button", { name: "修订" }));
    expect((screen.getByRole("textbox", { name: "判断内容" }) as HTMLTextAreaElement).value).toBe("keep my conflict draft");
  });
  it.each(["account", "session", "project", "revocation"])("drops drafts, source conditions and late reads on a %s boundary", async boundary => {
    let resolve!: (value: JudgmentProjection) => void;
    const { props, rerender } = setup(vi.fn().mockImplementation(() => new Promise(done => { resolve = done; })));
    await visit(); fireEvent.click(screen.getByRole("button", { name: "读取判断关系" }));
    const next = boundary === "account" ? { authzEpoch: 2 } : boundary === "session" ? { judgmentScopeKey: "owner-A/session-2" }
      : boundary === "revocation" ? { revocationEpoch: 1 } : { projectId: "p2" };
    rerender(<WorkbenchResearchArtifactsPanel {...props} {...next} data={{ ...props.data, ...next, judgments: [], evidence: [], matrix: undefined }} />);
    await act(async () => resolve(projection()));
    expect(screen.queryByText(card.claim)).toBeNull(); expect(screen.queryByRole("textbox", { name: "判断内容" })).toBeNull();
    expect(screen.queryByText(data.evidence[0].sourceKey)).toBeNull();
  });
  it("keeps a draft visible but read-only after a transient refresh, and removes it on source invalidation", async () => {
    const { props, rerender, loadProjection } = setup(); await visit(); await read();
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    fireEvent.change(screen.getByRole("textbox", { name: "判断内容" }), { target: { value: "retained until revoked" } });
    loadProjection.mockRejectedValue(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "刷新判断关系" }));
    await screen.findByRole("alert");
    expect((screen.getByRole("textbox", { name: "判断内容" }) as HTMLTextAreaElement).value).toBe("retained until revoked");
    expect((screen.getByRole("button", { name: "保存草稿" }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<WorkbenchResearchArtifactsPanel {...props} revocationEpoch={1} data={{ ...props.data, revocationEpoch: 1, evidence: [], judgments: [], matrix: undefined }} />);
    expect(screen.queryByRole("textbox", { name: "判断内容" })).toBeNull(); expect(screen.queryByText("retained until revoked")).toBeNull();
  });
  it("shows fixed-version columns, exact local source anchors and separate conditions through the shared matrix", async () => {
    const value = projection(), file = value.evidence[2];
    value.cards[0].supportingEvidenceIds = [file.id];
    value.matrix.items = [{ ...value.matrix.items[0], evidenceId: file.id }];
    value.matrix.evidenceSections = { [file.id]: "§8.3" };
    const { onOriginal } = setup(vi.fn().mockResolvedValue(value)); await visit();
    fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "正在读取判断关系…" })).toBeNull());
    expect(screen.getAllByRole("columnheader")).toHaveLength(4);
    const matrix = screen.getByRole("region", { name: "矩阵横向滚动区域" });
    fireEvent.click(within(matrix).getByRole("button", { name: /打开原文/ }));
    await waitFor(() => expect(onOriginal).toHaveBeenCalledWith({ fileId: "private-pdf", parseVersion: "parse-v1", locationId: "private-location-3", useSegmentBounds: true, location: { kind: "pdf", page: 3 } }));
    expect(within(matrix).getByText("§8.3")).toBeTruthy();
    const summary = matrix.querySelector("summary")!; fireEvent.click(summary);
    await waitFor(() => expect(matrix.querySelector("dl")).toBeTruthy());
    expect(matrix.querySelector("dl")?.textContent).toContain("硬件");
  });
  it("does not open a card source after switching sessions during verification", async () => {
    const { props, rerender, onOriginal } = setup();
    let finish!: () => void;
    props.judgmentActions.verifySource.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    await visit(); await read();
    fireEvent.click(screen.getByRole("button", { name: "修订" }));
    fireEvent.click(screen.getByRole("button", { name: /^打开原文/ }));
    expect(props.judgmentActions.verifySource).toHaveBeenCalledWith(data.evidence[2], card.id, card.revision);
    rerender(<WorkbenchResearchArtifactsPanel {...props} judgmentScopeKey="another-session" />);
    await act(async () => finish());
    expect(onOriginal).not.toHaveBeenCalled();
  });
  it("renders three papers with two versions each and four mechanisms in the actual shared container", async () => {
    const value = projection(), template = value.evidence[0];
    value.evidence = ["FreeToken", "SeqMoE", "ExactMoE"].flatMap((displayName, index) => [1, 2].map(version => ({ ...template,
      id: `${displayName}-v${version}`, displayName, sourceKey: `arxiv:2609.${12978 + index}`, pinnedRevision: `v${version}`,
      paperIdentity: { ...template.paperIdentity, arxivId: `2609.${12978 + index}`, version }, locator: { ...template.locator, section: "§8.3" } })));
    const mechanisms = ["device_mapping", "tag_lifecycle", "continuous_batching", "EP"];
    value.cards = mechanisms.map((mechanismKey, index) => ({ ...card, id: `judgment-${index}`, mechanismKey, supportingEvidenceIds: [value.evidence[index].id] }));
    value.matrix.items = value.cards.map((item, index) => ({ ...data.matrix!.items[0], judgmentId: item.id, mechanismKey: item.mechanismKey, evidenceId: value.evidence[index].id }));
    value.matrix.evidenceSections = Object.fromEntries(value.evidence.map(item => [item.id, "§8.3"]));
    const { props } = setup(vi.fn().mockResolvedValue(value)); await visit(); fireEvent.click(screen.getByRole("button", { name: "对照矩阵" }));
    await waitFor(() => expect(screen.getAllByRole("columnheader")).toHaveLength(7));
    expect(screen.getAllByRole("rowheader").map(row => row.textContent)).toEqual(mechanisms);
    expect(screen.getAllByRole("cell").filter(cell => !cell.querySelector("article")).every(cell => cell.textContent?.includes("未知"))).toBe(true);
    const source = screen.getAllByRole("button", { name: /固定版本原文/ })[0];
    const link = document.createElement("a"), close = vi.fn();
    const navigate = vi.spyOn(link, "click").mockImplementation(() => undefined);
    const open = vi.spyOn(window, "open").mockReturnValueOnce(null)
      .mockReturnValue({ document: { createElement: () => link }, close } as unknown as Window);
    try {
      fireEvent.click(source);
      expect(screen.getByText(/阻止打开/)).toBeTruthy();
      expect(navigate).not.toHaveBeenCalled();
      fireEvent.click(source);
      await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
      expect(link.href).toContain("2609.12978v1");
      expect(link.rel).toContain("noreferrer");
      expect(close).not.toHaveBeenCalled();
      props.judgmentActions.verifySource.mockRejectedValueOnce(new Error("revoked"));
      fireEvent.click(source);
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(navigate).toHaveBeenCalledOnce();
    } finally { open.mockRestore(); }
  });
  it("shows an existing note relationship read-only without any write interface", async () => {
    const open = vi.fn(), { props, rerender, save } = setup();
    rerender(<WorkbenchResearchArtifactsPanel {...props} canWrite={false} onOpenJudgmentNote={open}
      data={{ ...props.data, judgments: [{ ...card, noteId: "existing-note" }] }} />);
    await visit(); fireEvent.click(screen.getByRole("button", { name: "打开笔记" }));
    expect(open).toHaveBeenCalledWith("existing-note"); expect(save).not.toHaveBeenCalled();
  });
});

it("refuses a stale file locator and a mismatched arXiv pin instead of jumping to a newer version", () => {
  const onOriginal = vi.fn(), file = data.evidence[2];
  const view = render(<JudgmentSourceLink judgmentId={card.id} revision={card.revision} item={{ ...file, locator: { ...file.locator, parseVersion: "other-version" } }} onOriginal={onOriginal} />);
  expect(screen.queryByRole("button")).toBeNull(); expect(onOriginal).not.toHaveBeenCalled();
  view.rerender(<JudgmentSourceLink judgmentId={card.id} revision={card.revision} item={{ ...data.evidence[0], pinnedRevision: "v7", paperIdentity: { ...data.evidence[0].paperIdentity, arxivId: "2609.12978", version: 1 } }} />);
  expect(screen.queryByRole("link")).toBeNull(); expect(screen.getByText(/回跳暂不可用/)).toBeTruthy();
});
