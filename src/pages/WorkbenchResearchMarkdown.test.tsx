// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSafeSkillMarkdown } from "./WorkbenchResearchMarkdown";
import type { LocalFileAnchor } from "./workbench-local-files-types";

afterEach(cleanup);

it("structures notes and keeps references, calls to action and code distinct", () => {
  const text = [
    "## 调度争用", "### 推理链", "1. 内存 → 并发 [材料:E1 p.2]", "2. 负载 [PagedAttention p.4]",
    "- 调度 [vLLM #42]", "视觉未核查", "撤回判据：无收益", "| 条件 | 结果 |", "| --- | --- |",
    "| 32K | 未知 |", "```text", "<img src=x onerror=alert(1)>", "```",
  ].join("\n");
  const { container } = render(<article>{renderSafeSkillMarkdown(text)}</article>);
  expect(screen.getAllByRole("heading")).toHaveLength(2);
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(container.querySelectorAll(".wb-citation")).toHaveLength(3);
  expect(container.querySelectorAll(".wb-research-warning,.wb-decision")).toHaveLength(2);
  expect(screen.getByRole("table").textContent).toContain("32K");
  expect(container.querySelector("pre code")?.textContent).toBe("<img src=x onerror=alert(1)>");
  expect(container.querySelector("img,script,a")).toBeNull();
});

it("renders unsafe syntax as literal text even inside structured blocks", () => {
  const attack = "[来源](javascript:alert(1)) ![图](https://example.invalid/x) <script>bad()</script>";
  const { container } = render(<article>{renderSafeSkillMarkdown("## " + attack + "\n- " + attack)}</article>);
  expect(screen.getByRole("heading").textContent).toBe(attack);
  expect(screen.getByRole("listitem").textContent).toBe(attack);
  expect(container.querySelector("img,script,a,iframe")).toBeNull();
});
const anchor: LocalFileAnchor = { fileId: "paper", parseVersion: "v1", locationId: "p123", location: { kind: "pdf", page: 123 } };
const token = "[材料:论文甲 p.123]";
const anchors = new Map([[token, { anchor, label: "论文甲 · 第 123 页，查看原文" }]]);

it("renders all 266 authorized occurrences as native keyboard accessible buttons", () => {
  const onOriginal = vi.fn();
  const markdown = "## 正文\n" + Array.from({ length: 266 }, (_, n) => `${n}. 结果 ${token}`).join("\n");
  render(<>{renderSafeSkillMarkdown(markdown, { anchors, onOriginal })}</>);
  const buttons = screen.getAllByRole("button", { name: "论文甲 · 第 123 页，查看原文" });
  expect(buttons).toHaveLength(266);
  buttons.forEach(button => {
    expect(button.getAttribute("type")).toBe("button");
    expect(button.classList.contains("wb-citation")).toBe(true);
    fireEvent.click(button);
  });
  expect(onOriginal).toHaveBeenCalledTimes(266);
  expect(onOriginal.mock.calls.every(([value]) => value === anchor)).toBe(true);
});

it("binds headings, bold prose, list items and table cells without active URLs or HTML", () => {
  const onOriginal = vi.fn();
  const { container } = render(<>{renderSafeSkillMarkdown(`### ${token}\n**结果 ${token}**\n- ${token}\n| 结果 | 依据 |\n|---|---|\n| 实验 | ${token} |\n<img src=x onerror=alert(1)> ${token} [link](javascript:alert(1))`, { anchors, onOriginal })}</>);
  expect(screen.getAllByRole("button")).toHaveLength(5);
  expect(container.querySelector("img, script, a, iframe")).toBeNull();
});

it("leaves unknown, revoked, placeholder and unqualified markers inert", () => {
  const onOriginal = vi.fn();
  const context = { anchors: new Map([...anchors, ["[sid]", { anchor, label: "must never be used" }]]), onOriginal };
  const { rerender, container } = render(<>{renderSafeSkillMarkdown(`${token} [材料:外部 p.123] [sid] [1234567890abcdef] [p.123]`, context)}</>);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  rerender(<>{renderSafeSkillMarkdown(`${token} [sid]`, { anchors: new Map(), onOriginal })}</>);
  expect(screen.queryByRole("button")).toBeNull();
  fireEvent.click(container);
  expect(onOriginal).not.toHaveBeenCalled();
});
