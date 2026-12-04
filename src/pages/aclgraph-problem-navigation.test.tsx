// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AclGraphTopic from "./AclGraphTopic";

function LocationProbe() {
  const { search } = useLocation();
  const navigate = useNavigate();
  return <>
    <output aria-label="当前查询参数">{search}</output>
    <button onClick={() => navigate(-1)}>浏览器后退</button>
    <button onClick={() => navigate(1)}>浏览器前进</button>
  </>;
}

function show(search: string) {
  return render(<MemoryRouter initialEntries={["/topics/aclgraph" + search]}>
    <AclGraphTopic />
    <LocationProbe />
  </MemoryRouter>);
}

beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("ACL Graph single-problem navigation", () => {
  it("opens a single problem, places the takeaway first and records topic switches in history", () => {
    const { container } = show("?view=analysis");
    const overview = screen.getByRole("navigation", { name: "核心问题导航" });
    expect(within(overview).getAllByRole("link")).toHaveLength(6);
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(0);
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("group", { name: /材料类型|卡片类型/ })).toBeNull();

    fireEvent.click(within(overview).getByRole("link", { name: /02.*地址稳定/ }));
    expect(screen.getByLabelText("当前查询参数").textContent).toBe("?view=analysis&problem=p2");
    expect(container.querySelectorAll(".acl-problem-section")).toHaveLength(1);
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(8);
    expect(screen.queryByRole("group", { name: /材料类型|卡片类型/ })).toBeNull();
    expect(container.querySelector(".acl-problem-header")?.textContent).toContain("关键判断");
    expect(container.querySelector(".acl-gap-panel")?.textContent).not.toContain("关键判断");
    expect(document.activeElement?.id).toBe("acl-problem-heading-p2");

    fireEvent.click(within(screen.getByRole("navigation", { name: "相邻问题" })).getByRole("link", { name: /下一题/ }));
    expect(screen.getByLabelText("当前查询参数").textContent).toBe("?view=analysis&problem=p3");
    expect(screen.getByRole("link", { name: /03 多优化/ }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "浏览器后退" }));
    expect(container.querySelector(".acl-problem-section")?.id).toBe("problem-p2");
    fireEvent.click(screen.getByRole("button", { name: "浏览器前进" }));
    expect(container.querySelector(".acl-problem-section")?.id).toBe("problem-p3");
    fireEvent.change(screen.getByRole("combobox", { name: "切换当前问题" }), { target: { value: "p5" } });
    expect(container.querySelector(".acl-problem-section")?.id).toBe("problem-p5");
    fireEvent.click(screen.getByRole("link", { name: "六题总览" }));
    expect(container.querySelectorAll(".acl-problem-index-link")).toHaveLength(6);
  });

  it("separates material search from the directory and filters matching materials only", () => {
    const { container } = show("?view=analysis");
    fireEvent.click(screen.getByRole("link", { name: "搜索论文与 PR" }));
    expect(screen.getByLabelText("当前查询参数").textContent).toBe("?view=analysis&panel=materials");
    expect(screen.queryByRole("navigation", { name: "核心问题导航" })).toBeNull();
    const search = screen.getByRole("searchbox", { name: "筛选论文或 PR 卡片" });
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "结果的材料类型" })).toBeNull();
    fireEvent.change(search, { target: { value: "22172" } });
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "#22172" } });
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(1);
    const filters = screen.getByRole("group", { name: "结果的材料类型" });
    fireEvent.click(within(filters).getByRole("button", { name: "论文" }));
    expect(screen.getByText("0 条匹配材料")).toBeTruthy();
    fireEvent.click(within(filters).getByRole("button", { name: "工程 PR" }));
    const result = screen.getByRole("button", { name: /#22172/ });
    fireEvent.click(result);
    expect(screen.getByRole("dialog").textContent).toContain("#22172");
    expect(container.querySelector(".acl-problem-result")?.id).toBe("problem-p6");
    expect(container.querySelector(".acl-problem-header")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "浏览器后退" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("#22172");
    fireEvent.click(screen.getByRole("button", { name: "浏览器前进" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(1);
    fireEvent.click(screen.getByRole("link", { name: "问题目录" }));
    expect(container.querySelectorAll(".acl-problem-index-link")).toHaveLength(6);
  });

  it("opens existing card deep links inside the owning problem", () => {
    const { container } = show("?view=analysis&problem=p1&card=pr-vllm-ascend-22172");
    expect(screen.getByLabelText("当前查询参数").textContent).toBe("?view=analysis&problem=p6&card=pr-vllm-ascend-22172");
    expect(screen.getByRole("dialog").textContent).toContain("#22172");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container.querySelector(".acl-problem-section")?.id).toBe("problem-p6");
  });
});
