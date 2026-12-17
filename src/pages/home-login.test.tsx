// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { AskResearch } from "../views/ResearchIndex";
import ResearchWorkbench from "./ResearchWorkbench";
import AuthLoginPage from "./AuthLoginPage";
import { clearHomeQuestion } from "./research-prefill";

vi.mock("./WorkbenchSession", () => ({
  useWorkbenchSession: () => ({ session: null, checking: false, logoutRetry: null, clearLoginResult: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  clearHomeQuestion();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it.each([true, false])("keeps an unsent home question across GitHub navigation via login=%s", async viaLogin => {
  vi.stubEnv("VITE_WORKBENCH_MODE", "enabled");
  render(<MemoryRouter><Routes>
    <Route path="/" element={<AskResearch />} />
    <Route path="/research" element={<ResearchWorkbench />} />
    <Route path="/login" element={<AuthLoginPage />} />
  </Routes></MemoryRouter>);
  const question = "KV Cache 审核问题";
  fireEvent.change(screen.getByLabelText("研究问题"), { target: { value: question } });
  fireEvent.click(screen.getByLabelText("进入研究查询"));
  expect(await screen.findByText(question)).toBeTruthy();
  if (viaLogin) fireEvent.click(screen.getByText("前往登录"));
  const github = await screen.findByText("使用 GitHub 账号登录");
  expect(github.getAttribute("href")).toBe("/auth/github/login?return_to=%2F%23%2Fresearch");
  github.addEventListener("click", event => event.preventDefault());
  fireEvent.click(github);
  cleanup();
  vi.resetModules();
  const restored = await import("./research-prefill");
  expect(restored.homeQuestion()).toBe(question);
  vi.useFakeTimers();
  vi.advanceTimersByTime(600001);
  expect(restored.homeQuestion()).toBe("");
  restored.clearHomeQuestion();
  expect(sessionStorage.getItem("overview-question-v1")).toBeNull();
});
