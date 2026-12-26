// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter } from "react-router-dom";
import { clearHomeQuestion, prepareHomeQuestion } from "./research-prefill";
import ResearchWorkbench from "./ResearchWorkbench";

// Observe module evaluation, not just visibility. A static import would load it even for a guest.
const loaded = vi.hoisted(() => new Set<string>());
vi.mock("./WorkbenchWorkspace", () => {
  loaded.add("legacy");
  return { default: () => <p>旧版工作区</p> };
});
vi.mock("./WorkbenchAgentWorkspace", () => {
  loaded.add("agent");
  return { default: ({ initialQuestion }: { initialQuestion: string }) =>
    <input aria-label="草稿" defaultValue={initialQuestion} /> };
});
vi.mock("./WorkbenchAdmin", () => {
  loaded.add("admin");
  return { default: () => <p>用户管理</p> };
});
vi.mock("./WorkbenchArchives", () => {
  loaded.add("archives");
  return { default: () => <p>归档列表</p> };
});

const member = { user_id: "reader", is_admin: false, authz_version: 1 };
const state = {
  api: {}, checking: false, logoutRetry: null, research: { path: "/research", scrollY: 0 },
  session: undefined as { member: typeof member; expires_at: string } | undefined,
};
vi.mock("./WorkbenchSession", () => ({ useWorkbenchSession: () => state }));

afterEach(() => {
  cleanup();
  clearHomeQuestion();
});

it("loads only the permitted view and preserves the question and draft across navigation", async () => {
  prepareHomeQuestion("如何优化矩阵乘？");
  function App() {
    return <MemoryRouter initialEntries={["/research"]}>
      <Link to="/research/admin">管理</Link>
      <Link to="/research/archives">归档</Link>
      <Link to="/research">研究</Link>
      <ResearchWorkbench />
    </MemoryRouter>;
  }
  const view = render(<App />);
  expect(screen.getByRole("link", { name: "登录后继续" })).toBeTruthy();
  expect(loaded.size).toBe(0);

  state.session = { member, expires_at: "2099-01-01T00:00:00Z" };
  view.rerender(<App />);
  const draft = await screen.findByDisplayValue("如何优化矩阵乘？");
  expect([...loaded]).toEqual(["agent"]);
  fireEvent.change(draft, { target: { value: "未发送的草稿" } });
  const go = (name: string) => fireEvent.click(screen.getByRole("link", { name }));
  go("管理");
  expect(screen.getByText(/没有管理权限/)).toBeTruthy();
  expect([...loaded]).toEqual(["agent"]);
  go("归档");
  await screen.findByText("归档列表");
  expect([...loaded]).toEqual(["agent", "archives"]);
  go("研究");
  expect(screen.getByRole("textbox", { name: "草稿" })).toBe(draft);
  expect(screen.getByDisplayValue("未发送的草稿")).toBe(draft);
});
