// @vitest-environment jsdom
import { StrictMode, useLayoutEffect, useRef } from "react";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import WorkbenchNoteEditor from "./WorkbenchNoteEditor";

afterEach(cleanup);

const body = () => screen.getByLabelText("自写笔记正文") as HTMLTextAreaElement;

function draft(id: string, save: () => void, initial = "", busy = false) {
  return <WorkbenchNoteEditor key={id} mode="create" initialHighlightText="原文摘录"
    initialNoteMarkdown={initial} initialColor="yellow" initialTags={[]} targetLabel="文件"
    archived={false} canWrite busy={busy} onSubmit={save} onCancel={() => {}} />;
}

it("keeps the first edit made after DOM commit and before passive effects, including StrictMode replay", async () => {
  const save = vi.fn();
  function FirstEdit() {
    const entered = useRef(false);
    useLayoutEffect(() => {
      // A single input before passive initialization. Never retype on effect replay.
      if (entered.current) return;
      entered.current = true;
      const field = body();
      field.dispatchEvent(createEvent.input(field, { target: { value: "对比记录" } }));
    }, []);
    return draft("first", save);
  }
  await act(async () => { render(<StrictMode><FirstEdit /></StrictMode>); });
  expect(body().value).toBe("对比记录");
  await act(async () => { fireEvent.click(screen.getByText("保存笔记")); });
  expect(save).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ noteMarkdown: "对比记录" }));
});

it("keeps edits during refresh and resets on replacement or an explicit reload", () => {
  const save = vi.fn();
  const view = render(draft("a", save, "原稿"));
  fireEvent.change(body(), { target: { value: "未提交正文" } });
  fireEvent.change(screen.getByLabelText("标签"), { target: { value: "标签一" } });
  fireEvent.click(screen.getByText("蓝色"));
  view.rerender(draft("a", save, "原稿", true));
  view.rerender(draft("a", save, "原稿"));
  expect(body().value).toBe("未提交正文");
  expect((screen.getByLabelText("标签") as HTMLInputElement).value).toBe("标签一");
  expect(screen.getByText(/蓝色/).getAttribute("aria-pressed")).toBe("true");
  view.rerender(draft("a", save, "最新版本"));
  expect(body().value).toBe("最新版本");
  expect((screen.getByLabelText("标签") as HTMLInputElement).value).toBe("");
  expect(screen.getByText(/黄色/).getAttribute("aria-pressed")).toBe("true");
  fireEvent.change(body(), { target: { value: "本地改写" } });
  view.rerender(draft("b", save, "最新版本"));
  expect(body().value).toBe("最新版本");
  expect(save).not.toHaveBeenCalled();
});

it("accepts a highlight alone, deduplicates submission and fences a late failure after switching notes", async () => {
  let reject!: (error: Error) => void;
  const save = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const view = render(draft("a", save));
  const form = screen.getByRole("form");
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(save).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ highlightText: "原文摘录", noteMarkdown: "" }));
  view.rerender(draft("b", save));
  fireEvent.change(body(), { target: { value: "第二条" } });
  await act(async () => { reject(new Error("failed")); });
  expect(body().value).toBe("第二条");
  expect(screen.queryByRole("alert")).toBeNull();
});
