// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useRef } from "react";
import * as session from "./WorkbenchSession";
import { WorkbenchApi, type Session } from "./workbench-api";
import { resolvePublicSelection, sourceIdentity } from "./public-content-source";
import { discussionScope, publishComment, useTopicThreads } from "./workbench-topic-discussions";
import { TopicCommentForm, type CommentDraft } from "./WorkbenchTopicCommentForm";
import WorkbenchCommentPanel from "./WorkbenchCommentPanel";

const source = { kind: "page", id: "topics-demo", version: "a".repeat(64) } as const;
const blocks = new Map([["/blocks/0", "调度开销"]]);
const identity = sourceIdentity(source);
const anchor = "pub-sel:v1?ptr=%2Fblocks%2F0&s=0&e=2";
const selection = resolvePublicSelection(source, blocks, { dailyReportId: identity, anchor });
const first = {
  id: "e927ad5b-6661-4a95-859f-12cf9a3dad85", author: "林", text: "测量方法", createdAt: "2026-12-01",
  reactions: [{ emoji: "👍", count: 1, mine: false }],
};
const reply = { ...first, id: "66265630-8390-4803-9ded-9b0148cc7b03", text: "回复内容", reactions: [] };
const activate = vi.fn();
const close = vi.fn();
function Panel({ content = blocks }: { content?: typeof blocks } = {}) {
  const drafts = useRef(new Map<string, CommentDraft>()).current;
  return <WorkbenchCommentPanel open source={source} blocks={content} comments={useTopicThreads(identity)}
    hidden={false} drafts={drafts} unavailable={false} disabled={false} sending={false}
    onSaving={vi.fn()} onActivate={activate} onClose={close} onOpen={vi.fn()} onToggleMarks={vi.fn()} />;
}
function setup(role = "researcher", readOnly = false) {
  const api = new WorkbenchApi();
  const account = { csrf_token: "csrf", member: { user_id: "reader", role, read_only: readOnly } } as Session;
  api.adoptSession(account);
  const state = { api, session: account } as session.WorkbenchSessionState;
  vi.spyOn(session, "useWorkbenchSession").mockReturnValue(state);
  const write = vi.fn(async (url: string, init: RequestInit) => {
    const { emoji, active } = JSON.parse(String(init.body));
    const id = url.split("/").at(-2);
    return Response.json({ id, reactions: [{ emoji, count: active ? 2 : 1, mine: active }] });
  });
  const get = vi.fn(async (url: string) => Response.json({
    items: url.includes("head=") ? [{ ...first, anchor }] : url.includes("anchor=") ? [first, reply] : [{ head: first.id, count: 2, anchor }], next: null,
  }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => init.method === "GET" ? get(url) : write(url, init));
  return { get, write, state };
}
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals();
});

it("reacts to the preview without activating the quote and shares updates with the expanded thread", async () => {
  const { write, get } = setup();
  render(<Panel />);
  fireEvent.click(await screen.findByRole("button", { name: "👍", pressed: false }));
  await waitFor(() => expect(screen.getByRole("button", { pressed: true }).getAttribute("aria-disabled")).toBe("false"));
  expect(activate).not.toHaveBeenCalled();
  expect(get.mock.calls.every(([url]) => !url.includes("/reaction"))).toBe(true);
  expect(write.mock.calls[0][0]).toBe("/api/feedback/v1/topic-comments/" + first.id + "/reaction");
  expect(write.mock.calls[0][1]).toMatchObject({ method: "PUT", headers: { "X-CSRF-Token": "csrf" } });
  expect(JSON.parse(String(write.mock.calls[0][1].body))).toEqual({ emoji: "👍", active: true, source: identity, anchor });
  fireEvent.click(screen.getByText("1 条回复"));
  await screen.findByText(reply.text);
  const draft = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: "保留草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "👍", pressed: false }));
  await waitFor(() => expect(screen.getByRole("button", { name: "👍", pressed: true }).getAttribute("aria-disabled")).toBe("false"));
  expect(draft.value).toBe("保留草稿");
  fireEvent.click(screen.getByText("收起讨论"));
  fireEvent.click(screen.getByRole("button", { name: "👍", pressed: true }));
  await screen.findByRole("button", { name: "👍", pressed: false });
  expect(JSON.parse(String(write.mock.calls.at(-1)![1].body)).active).toBe(false);
  expect(activate).not.toHaveBeenCalled();
});

it("shows one six-item row and the emoji library, handles Escape and targets the exact reply", async () => {
  const { write } = setup();
  render(<Panel />);
  fireEvent.click(await screen.findByText("1 条回复"));
  await screen.findByText(reply.text);
  const trigger = screen.getAllByLabelText("添加表情回复")[1];
  fireEvent.click(trigger);
  const menu = await screen.findByLabelText("选择表情");
  const quick = await within(menu).findByRole("group", { name: "常用表情" });
  expect(within(quick).getAllByRole("button").length).toBeGreaterThan(0);
  expect(menu.querySelector("input,[aria-pressed]")).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toBe("😀");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByLabelText("选择表情")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByText("😀"));
  await waitFor(() => expect(screen.getByRole("button", { pressed: true }).getAttribute("aria-disabled")).toBe("false"));
  expect(write.mock.calls[0][0]).toContain(reply.id);
  expect(write).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText("选择表情")).toBeNull();
});

it("keeps the active draft across session checks, pagination and failed reactions", async () => {
  const { get, write, state } = setup();
  get.mockResolvedValueOnce(Response.json({ items: [reply], next: reply.id }))
    .mockResolvedValueOnce(Response.json({ items: [first], next: null }));
  let reject!: () => void;
  write.mockImplementationOnce(() => new Promise((_, error) => { reject = () => error(Error()); }));
  const editor = () => <TopicCommentForm visible selection={selection} />;
  const { rerender } = render(editor());
  fireEvent.click(await screen.findByText("查看更早评论"));
  const field = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "草稿" } });
  field.setSelectionRange(1, 1);
  for (const check of [{ validating: true, routineRevalidating: true }, { checkError: "offline" }]) {
    vi.mocked(session.useWorkbenchSession).mockReturnValue({ ...state, ...check });
    rerender(editor());
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(1);
    expect((field.form!.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(!!check.checkError);
    if (check.checkError) fireEvent.submit(field.form!);
  }
  vi.mocked(session.useWorkbenchSession).mockReturnValue(state);
  rerender(editor());
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "👍", pressed: false }));
  fireEvent.click(screen.getByRole("button", { name: "👍", pressed: true }));
  expect(write).toHaveBeenCalledTimes(1);
  await act(async () => reject());
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", { name: "👍", pressed: false }).getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "👍", pressed: false }));
  await waitFor(() => expect(screen.getByRole("button", { pressed: true }).getAttribute("aria-disabled")).toBe("false"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("草稿");
  expect(get).toHaveBeenCalledTimes(2);
  expect(screen.getByText(reply.text)).toBeTruthy();
});

it("jumps to every category without reacting, then submits only the chosen emoji", async () => {
  const { write } = setup();
  render(<Panel />);
  const trigger = await screen.findByLabelText("添加表情回复");
  fireEvent.click(trigger);
  const nav = await screen.findByRole("group", { name: "表情分类" });
  const buttons = within(nav).getAllByRole("button");
  const firstEmoji = ["😀", "👋", "🐵", "🍇", "🌍", "🎃", "👓", "🏧", "🏁"];
  expect(buttons).toHaveLength(firstEmoji.length);
  for (const [i, button] of buttons.entries()) {
    fireEvent.click(button);
    expect(nav.querySelectorAll("[aria-current]")).toHaveLength(1);
    expect(button.getAttribute("aria-current")).toBe("location");
    expect(document.activeElement?.textContent).toBe(firstEmoji[i]);
  }
  expect(write).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  fireEvent.keyDown(buttons[8], { key: "ArrowRight" });
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "PageDown" });
  expect(document.activeElement?.textContent).toBe("👋");
  fireEvent.click(document.activeElement!);
  await waitFor(() => expect(screen.getByRole("button", { pressed: true }).getAttribute("aria-disabled")).toBe("false"));
  expect(write).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(write.mock.calls[0][1].body)).emoji).toBe("👋");
  fireEvent.click(trigger);
  const reopened = await screen.findByRole("group", { name: "表情分类" });
  expect(reopened.querySelector("[aria-current]")?.getAttribute("aria-label")).toBe("人物与手势");
});

it("tracks scrolling between sections and keeps the quick row available deep in the catalog", async () => {
  const { write } = setup();
  render(<Panel />);
  fireEvent.click(await screen.findByLabelText("添加表情回复"));
  const nav = await screen.findByRole("group", { name: "表情分类" });
  const quick = screen.getByRole("group", { name: "常用表情" });
  const grid = document.querySelector<HTMLElement>(".reaction-grid")!;
  // jsdom has no layout. Simulate a 40px cell and the section offsets.
  vi.spyOn(quick.firstElementChild!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 40, 40));
  Array.from(grid.children).forEach((section, i) => {
    Object.defineProperty(section, "offsetTop", { value: i * 20000 });
  });
  fireEvent.scroll(grid, { target: { scrollTop: 28000 } });
  expect(nav.querySelector("[aria-current]")?.getAttribute("aria-label")).toBe("人物与手势");
  expect(grid.querySelectorAll("button").length).toBeLessThan(400);
  expect(within(quick).getAllByRole("button")).toHaveLength(6);
  fireEvent.scroll(grid, { target: { scrollTop: 40000 } });
  expect(nav.querySelector("[aria-current]")?.getAttribute("aria-label")).toBe("动物与自然");
  fireEvent.click(within(nav).getByRole("button", { name: "旗帜" }));
  expect(grid.scrollTop).toBe(160000);
  expect(write).not.toHaveBeenCalled();
});

it.each([["viewer", false], ["researcher", true]] as const)("keeps %s (read-only %s) view only", async (role, readOnly) => {
  const { write } = setup(role, readOnly);
  render(<Panel />);
  fireEvent.click(await screen.findByRole("button", { name: "👍", pressed: false }));
  expect(screen.queryByLabelText("添加表情回复")).toBeNull();
  fireEvent.click(screen.getByText("1 条回复"));
  await screen.findByText(reply.text);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "👍", pressed: false }));
  expect(screen.queryByLabelText("添加表情回复")).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("keeps a confirmed reaction if a slower read returns the old preview", async () => {
  const { get } = setup();
  render(<Panel />);
  const chip = await screen.findByRole("button", { name: "👍", pressed: false });
  let finish!: (response: Response) => void;
  get.mockImplementation(url => url.includes("head=") ? new Promise(resolve => { finish = resolve; })
    : Promise.resolve(Response.json({ items: [{ head:first.id, count:2, anchor }], next:null })));
  fireEvent.focus(window);
  fireEvent.click(chip);
  await waitFor(() => expect(screen.getByRole("button", { name: "👍", pressed: true }).getAttribute("aria-disabled")).toBe("false"));
  await act(async () => finish(Response.json({ items: [{ ...first, text: "刷新后的内容", count: 2, anchor }], next: null })));
  await screen.findByText("刷新后的内容");
  expect(screen.getByRole("button", { name: "👍", pressed: true }).getAttribute("aria-pressed")).toBe("true");
});

it("retains the open picker across routine session checks without allowing unconfirmed writes", async () => {
  const { write, state: original } = setup();
  let confirm!: (approved: boolean) => void;
  const pending = new Promise<boolean>(resolve => { confirm = resolve; });
  const api = new WorkbenchApi(() => pending);
  api.adoptSession(original.session!);
  const { rerender } = render(<Panel />);
  fireEvent.click(await screen.findByLabelText("添加表情回复"));
  const option = await screen.findByText("🎉");
  vi.mocked(session.useWorkbenchSession).mockReturnValue({ ...original, api, validating: true, routineRevalidating: true });
  rerender(<Panel />);
  expect(screen.getByText("🎉")).toBe(option);
  fireEvent.click(option);
  expect(write).not.toHaveBeenCalled();
  await act(async () => confirm(true));
  await waitFor(() => expect(screen.getByRole("button", { pressed: true }).getAttribute("aria-disabled")).toBe("false"));
  expect(write).toHaveBeenCalledTimes(1);
});

it("only requests peer names on expansion, and follows the cursor without reacting", async () => {
  const { get, write } = setup();
  render(<Panel />);
  const chip = await screen.findByRole("button", { name: "👍", pressed: false });
  const count = within(chip.parentElement!).getByRole("button", { expanded: false });
  expect(get.mock.calls.some(([url]) => url.includes("/reaction"))).toBe(false);
  get.mockResolvedValueOnce(Response.json({id:first.id,emoji:"👍",items:["A"],next:"101"}));
  fireEvent.click(count);
  await screen.findByText("A");
  get.mockResolvedValueOnce(Response.json({id:first.id,emoji:"👍",items:["B"],next:null}));
  fireEvent.click(screen.getByRole("button",{name:"更多成员"}));
  await screen.findByText("A、B");
  const query = new URL(get.mock.calls.at(-1)![0], "https://example.test").searchParams;
  expect(Object.fromEntries(query)).toEqual({source:identity,anchor,emoji:"👍",after:"101"});
  fireEvent.click(count);
  expect(screen.queryByText("A、B")).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("fetches only the next visible previews, in text order rather than insertion order", async () => {
  const { get } = setup();
  const content = new Map(Array.from({ length: 25 }, (_, i) => ["/blocks/" + i, "段落 " + i]));
  const rows = [...content.keys()].map((key,i) => ({
    anchor: "pub-sel:v1?ptr=" + encodeURIComponent(key) + "&s=0&e=2", count: 1, head: crypto.randomUUID(), text: "body " + i,
  }));
  const batches: string[][] = [];
  get.mockImplementation(async url => {
    const heads = new URL(url, "https://example.test").searchParams.getAll("head");
    if (!heads.length) return Response.json({items: rows.map(({anchor,count,head}) => ({anchor,count,head})).reverse(), next: null, total: rows.length});
    batches.push(heads);
    return Response.json({items: heads.map(id => {
      const row = rows.find(item => item.head === id)!;
      return { ...first, id, anchor: row.anchor, text: row.text };
    }),next:null});
  });
  render(<Panel content={content} />);
  await screen.findByText("body 19");
  expect(batches).toEqual([rows.slice(0,20).map(r=>r.head)]);
  expect(screen.queryByText("body 20")).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"加载更多讨论"}));
  await screen.findByText("body 24");
  expect(batches.flat()).toEqual(rows.map(r=>r.head));
  expect(screen.queryByRole("button",{name:"加载更多讨论"})).toBeNull();
});

it("retains a newer receipt and follows the server cursor if the initial total is stale", async () => {
  const { get, state } = setup();
  const scope = discussionScope(identity, state.session!.member);
  const marker = { head: first.id, anchor, count: 1 };
  let finish!: (response: Response) => void;
  get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<Panel />);
  act(() => {
    publishComment(scope, { id: reply.id, thread: { ...marker, count: 2 } });
    publishComment(scope, { id: first.id, thread: marker });
    publishComment(scope + "-other", { id: reply.id, thread: { ...marker, count: 9 } });
  });
  await screen.findByText(first.text);
  await act(async () => finish(Response.json({ items: [marker], total: 2, next: first.id })));
  expect(screen.getByText("1 条回复")).toBeTruthy();
  const other = { head: crypto.randomUUID(), anchor: anchor.replace("s=0", "s=1"), count: 1 };
  get.mockResolvedValueOnce(Response.json({ items: [other], next: null }))
    .mockResolvedValueOnce(Response.json({ items: [{ ...reply, id: other.head, anchor: other.anchor }], next: null }));
  fireEvent.click(screen.getByRole("button", { name: "加载更多讨论" }));
  await screen.findByText(reply.text);
  expect(get.mock.calls.some(([url]) => url.includes("after=" + first.id))).toBe(true);
  expect(screen.getByText("1 条回复")).toBeTruthy();
});

it("preserves the mounted editor if an earlier batch moves its passage beyond the first page", async () => {
  const { get } = setup();
  const content = new Map(Array.from({ length: 20 }, (_, i) => ["/blocks/" + (i + 1), "段落 " + i]));
  const earlier = [...content.keys()].map(key => ({
    head: crypto.randomUUID(), anchor: "pub-sel:v1?ptr=" + encodeURIComponent(key) + "&s=0&e=2", count: 1,
  }));
  content.set("/blocks/0", "调度开销");
  render(<Panel content={content} />);
  fireEvent.click(await screen.findByText("1 条回复"));
  const editor = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: "draft" } });
  editor.setSelectionRange(2, 3);
  get.mockImplementation(async url => {
    const params = new URL(url, "https://example.test").searchParams;
    const heads = params.getAll("head");
    if (heads.length) return Response.json({ items: heads.map(id => ({
      ...first, id, anchor: earlier.find(item => item.head === id)?.anchor ?? anchor, text: "passage " + id,
    })), next: null });
    if (params.has("anchor")) return Response.json({ items: [first, reply], next: null });
    return Response.json({ items: earlier, next: null, total: earlier.length + 2 });
  });
  fireEvent.focus(window);
  await screen.findByText("passage " + earlier[0].head);
  expect(screen.getByRole("textbox")).toBe(editor);
  expect([editor.value, editor.selectionStart, editor.selectionEnd]).toEqual(["draft", 2, 3]);
});

it("applies a same-source reply receipt to the marker and refreshes only that thread", async () => {
  const {get,write} = setup();
  render(<Panel />);
  fireEvent.click(await screen.findByText("1 条回复"));
  await screen.findByText(reply.text);
  const draft = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(draft,{target:{value:"followup"}});
  const sent = { ...reply, id: crypto.randomUUID(), text: "followup" };
  write.mockResolvedValueOnce(Response.json({id:sent.id,thread:{anchor,count:3,head:first.id}}));
  get.mockResolvedValueOnce(Response.json({items:[first,reply,sent],next:null}));
  const before = get.mock.calls.length;
  fireEvent.submit(draft.form!);
  await waitFor(() => expect(draft.value).toBe(""));
  await screen.findByText("followup");
  const queries = get.mock.calls.slice(before).map(([url]) => new URL(url,"https://example.test").searchParams);
  expect(queries.map(q=>q.get("anchor"))).toEqual([anchor]);
  fireEvent.click(screen.getByText("收起讨论"));
  expect(screen.getByText("2 条回复")).toBeTruthy();
});
