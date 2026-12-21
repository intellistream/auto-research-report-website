// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useRef } from "react";
import * as session from "./WorkbenchSession";
import { WorkbenchApi, type Session } from "./workbench-api";
import { resolvePublicSelection, sourceIdentity } from "./public-content-source";
import { TopicCommentForm, useTopicThreads, type CommentDraft } from "./WorkbenchTopicCommentForm";
import WorkbenchCommentPanel from "./WorkbenchCommentPanel";

const source = { kind: "page", id: "topics-demo", version: "a".repeat(64) } as const;
const blocks = new Map([["/blocks/0", "调度开销"]]);
const identity = sourceIdentity(source);
const anchor = "pub-sel:v1?ptr=%2Fblocks%2F0&s=0&e=2";
const selection = resolvePublicSelection(source, blocks, { dailyReportId: identity, anchor });
const first = {
  id: "e927ad5b-6661-4a95-859f-12cf9a3dad85", author: "林", text: "测量方法", createdAt: "2026-12-01",
  reactions: [{ emoji: "👍", others: ["陈"], mine: false }],
};
const reply = { ...first, id: "66265630-8390-4803-9ded-9b0148cc7b03", text: "回复内容", reactions: [] };
const activate = vi.fn();
const close = vi.fn();
function Panel() {
  const drafts = useRef(new Map<string, CommentDraft>()).current;
  return <WorkbenchCommentPanel open source={source} blocks={blocks} comments={useTopicThreads(identity, true)}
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
    return Response.json({ id, reactions: [{ emoji, others: ["陈"], mine: active }] });
  });
  const get = vi.fn(async (url: string) => Response.json({
    items: url.includes("preview=true") ? [{ ...first, count: 2, anchor }] : [first, reply], next: null,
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
  fireEvent.click(await screen.findByTitle("陈"));
  await screen.findByTitle("我、陈");
  expect(activate).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0][0]).toBe("/api/feedback/v1/topic-comments/" + first.id + "/reaction");
  expect(write.mock.calls[0][1]).toMatchObject({ method: "PUT", headers: { "X-CSRF-Token": "csrf" } });
  expect(JSON.parse(String(write.mock.calls[0][1].body))).toEqual({ emoji: "👍", active: true, source: identity, anchor });
  fireEvent.click(screen.getByText("1 条回复"));
  await screen.findByText(reply.text);
  const draft = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: "保留草稿" } });
  fireEvent.click(screen.getByTitle("陈"));
  await waitFor(() => expect(screen.getByTitle("我、陈").getAttribute("aria-disabled")).toBe("false"));
  expect(draft.value).toBe("保留草稿");
  fireEvent.click(screen.getByText("收起讨论"));
  fireEvent.click(screen.getByTitle("我、陈"));
  await screen.findByTitle("陈");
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
  expect(within(quick).getAllByRole("button").map(el => el.textContent)).toEqual(["👍", "✅", "👀", "🙏", "🎉", "🤔"]);
  expect(menu.querySelector("input,[aria-pressed]")).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement?.textContent).toBe("😀");
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByLabelText("选择表情")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByText("😀"));
  await screen.findByTitle("我、陈");
  expect(write.mock.calls[0][0]).toContain(reply.id);
  expect(write).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText("选择表情")).toBeNull();
});

it("retains older pages and the draft, rolls back failed writes and ignores double submits", async () => {
  const { get, write } = setup();
  get.mockResolvedValueOnce(Response.json({ items: [reply], next: reply.id }))
    .mockResolvedValueOnce(Response.json({ items: [first], next: null }));
  let reject!: () => void;
  write.mockImplementationOnce(() => new Promise((_, error) => { reject = () => error(Error()); }));
  render(<TopicCommentForm visible selection={selection} />);
  fireEvent.click(await screen.findByText("查看更早评论"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "草稿" } });
  fireEvent.click(await screen.findByTitle("陈"));
  fireEvent.click(screen.getByTitle("我、陈"));
  expect(write).toHaveBeenCalledTimes(1);
  await act(async () => reject());
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(screen.getByTitle("陈").getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(screen.getByTitle("陈"));
  await screen.findByTitle("我、陈");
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
  await screen.findByTitle("我、陈");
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
  fireEvent.click(await screen.findByTitle("陈"));
  expect(screen.queryByLabelText("添加表情回复")).toBeNull();
  fireEvent.click(screen.getByText("1 条回复"));
  await screen.findByText(reply.text);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByTitle("陈"));
  expect(screen.queryByLabelText("添加表情回复")).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("keeps a confirmed reaction if a slower read returns the old preview", async () => {
  const { get } = setup();
  render(<Panel />);
  const chip = await screen.findByTitle("陈");
  let finish!: (response: Response) => void;
  get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.focus(window);
  fireEvent.click(chip);
  await waitFor(() => expect(screen.getByTitle("我、陈").getAttribute("aria-disabled")).toBe("false"));
  await act(async () => finish(Response.json({ items: [{ ...first, text: "刷新后的内容", count: 2, anchor }], next: null })));
  await screen.findByText("刷新后的内容");
  expect(screen.getByTitle("我、陈").getAttribute("aria-pressed")).toBe("true");
});

it("keeps the focused comment and caret during session checks, but only posts after confirmation", async () => {
  const { write, state } = setup();
  const editor = () => <TopicCommentForm visible selection={selection} />;
  const { rerender } = render(editor());
  await screen.findByText(reply.text);
  const field = screen.getByRole("textbox") as HTMLTextAreaElement;
  const send = field.form!.querySelector("button[type=submit]") as HTMLButtonElement;
  fireEvent.change(field, { target: { value: "推理速度" } });
  field.setSelectionRange(2, 2);

  for (const pending of [{ validating: true, routineRevalidating: true }, { checkError: "offline" }]) {
    vi.mocked(session.useWorkbenchSession).mockReturnValue({ ...state, ...pending });
    rerender(editor());
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(2);
    expect(field.disabled).toBe(false);
    expect(send.disabled).toBe(true);
    // The keyboard shortcut submits the form directly, even when its button is disabled.
    fireEvent.submit(field.form!);
    expect(write).not.toHaveBeenCalled();
  }

  fireEvent.change(field, { target: { value: "推理优化速度" } });
  vi.mocked(session.useWorkbenchSession).mockReturnValue(state);
  rerender(editor());
  expect(document.activeElement).toBe(field);
  expect(send.disabled).toBe(false);
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(send);
  await waitFor(() => expect(field.value).toBe(""));
  expect(write).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(write.mock.calls[0][1].body)).text).toBe("推理优化速度");
});

it("retains the open picker across routine session checks without allowing unconfirmed writes", async () => {
  const { write, state: original } = setup();
  const { rerender } = render(<Panel />);
  fireEvent.click(await screen.findByLabelText("添加表情回复"));
  const option = await screen.findByText("🎉");
  vi.mocked(session.useWorkbenchSession).mockReturnValue({ ...original, validating: true, routineRevalidating: true });
  rerender(<Panel />);
  expect(screen.getByText("🎉")).toBe(option);
  fireEvent.click(option);
  expect(write).not.toHaveBeenCalled();
  vi.mocked(session.useWorkbenchSession).mockReturnValue(original);
  rerender(<Panel />);
  fireEvent.click(option);
  await screen.findByTitle("我、陈");
  expect(write).toHaveBeenCalledTimes(1);
});
