// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import WorkbenchNoteEditor from "./WorkbenchNoteEditor";

afterEach(cleanup);

const original = [
  "| A | B |", "| --- | --- |", "| 1 | 2 |", "",
  "```js", "if (a < b) return '<tag>';", "```", "",
  "- 第一层", "  - [链接](https://example.org/a)", "", "\\*保留转义\\*",
].join("\n");

function open(text: string) {
  const save = vi.fn();
  const view = render(<WorkbenchNoteEditor mode="edit" compact richText initialHighlightText="原文"
    initialNoteMarkdown={text} initialColor="yellow" initialTags={[]} targetLabel="专题"
    archived={false} canWrite onSubmit={save} onCancel={() => {}} />);
  return { ...view, save };
}

it.each(["open", "paste"])("preserves unsupported Markdown through real editor %s, save and reopen", async action => {
  const { unmount, save } = open(action === "open" ? original : "");
  if (action === "open") {
    expect((await screen.findByRole("table")).textContent).toBe("AB12");
    fireEvent.click(screen.getByText("编辑 Markdown"));
  } else {
    fireEvent.paste(await screen.findByRole("textbox", { name: "笔记内容" }), {
      clipboardData: { getData: (type: string) => type === "text/plain" ? original : "" },
    });
  }
  const input = screen.getByRole("textbox", { name: "笔记内容" }) as HTMLTextAreaElement;
  expect(input.value).toBe(original);
  const updated = original + "\n\n补充说明";
  fireEvent.change(input, { target: { value: updated } });
  fireEvent.click(screen.getByText("保存笔记"));
  const body = save.mock.calls[0][0].noteMarkdown;
  expect(body).toBe(updated);
  unmount();
  open(body);
  expect((await screen.findByRole("table")).textContent).toBe("AB12");
  expect(screen.getByText("if (a < b) return '<tag>';")).toBeTruthy();
  expect(screen.getByRole("link").getAttribute("href")).toBe("https://example.org/a");
  expect(screen.getAllByRole("list")).toHaveLength(2);
  expect(screen.getByText("*保留转义*")).toBeTruthy();
  expect(screen.getByText("补充说明")).toBeTruthy();
});

it("keeps ordinary formatted notes editable and comparison operators literal", async () => {
  const text = "**笔记**\n\n```js\na < b\n```";
  const { save } = open(text);
  const editor = await screen.findByRole("textbox", { name: "笔记内容" });
  expect(editor.querySelector("strong")?.textContent).toBe("笔记");
  expect(editor.querySelector("code")?.textContent).toBe("a < b");
  fireEvent.paste(editor, { clipboardData: { getData: () => "新增" } });
  fireEvent.click(screen.getByText("保存笔记"));
  expect(save.mock.calls[0][0].noteMarkdown).toContain("a < b");
});
