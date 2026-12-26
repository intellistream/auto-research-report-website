// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ModFilters } from "../features/group-mods/ModFilters";
import { SearchField } from "./Controls";

afterEach(cleanup);

function Search() {
  const [value, setValue] = useState("KV");
  return <SearchField value={value} onValue={setValue} label="关键词" />;
}

it("preserves composition and returns focus on keyboard and pointer clears", () => {
  render(<Search />);
  const field = screen.getByRole("searchbox") as HTMLInputElement;
  fireEvent.keyDown(field, { key: "Escape", isComposing: true });
  expect(field.value).toBe("KV");
  fireEvent.keyDown(field, { key: "Escape" });
  expect(field.value).toBe("");
  fireEvent.change(field, { target: { value: "推测解码" } });
  fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
  expect(field.value).toBe("");
  expect(document.activeElement).toBe(field);
});

it("keeps partial IME input out of search and commits the selected candidate once", () => {
  const update = vi.fn();
  const view = render(<SearchField value="" onValue={update} label="Search" />);
  const input = screen.getByRole("searchbox");
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "qiangzhan" } });
  fireEvent.change(input, { target: { value: "抢占" } });
  expect(update).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  expect(update.mock.calls).toEqual([["抢占"]]);
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "stale" } });
  view.rerender(<SearchField value="another" onValue={update} label="Search" />);
  fireEvent.compositionEnd(input);
  expect(update).toHaveBeenCalledOnce();
});

it("leaves Escape to the enclosing dialog", () => {
  const close = vi.fn();
  render(<div role="dialog" onKeyDown={close}><Search /></div>);
  const field = screen.getByRole("searchbox") as HTMLInputElement;
  fireEvent.keyDown(field, { key: "Escape" });
  expect(close).toHaveBeenCalledTimes(1);
  expect(field.value).toBe("KV");
});

it("commits advanced filters together, supports back, and preserves the snapshot on reset", async () => {
  const router = createMemoryRouter([{ path: "/group-mods", element:
    <ModFilters searchKey="q" reset={new URLSearchParams("snapshot=demo")}
      primary={{ key: "topic", label: "专题", all: "全部", options: [["kv", "KV 复用"]] }}
      extra={[{ key: "team", label: "归属", all: "全部", options: [["ours", "本组"]] }]} />
  }], { initialEntries: ["/group-mods?snapshot=demo&topic=kv"] });
  render(<RouterProvider router={router} />);
  const params = () => Object.fromEntries(new URLSearchParams(router.state.location.search));
  const selectTeam = () => {
    fireEvent.click(screen.getByRole("button", { name: /更多筛选/ }));
    fireEvent.change(screen.getByRole("combobox", { name: "归属" }), { target: { value: "ours" } });
    expect(params()).toEqual({ snapshot: "demo", topic: "kv" });
  };
  selectTeam();
  fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));
  expect(params()).toEqual({ snapshot: "demo", topic: "kv", team: "ours" });
  await act(() => router.navigate(-1));
  selectTeam();
  fireEvent.click(screen.getByRole("button", { name: "应用筛选" }));
  fireEvent.click(screen.getByRole("button", { name: "移除本组" }));
  expect(params()).toEqual({ snapshot: "demo", topic: "kv" });
  fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
  expect(params()).toEqual({ snapshot: "demo" });
  expect(document.activeElement).toBe(screen.getByRole("searchbox"));
});
