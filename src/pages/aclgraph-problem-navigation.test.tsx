// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACLGRAPH_PROBLEMS, READ_DEPTH_BADGES, formatPrStateBadge, VLLM_STATUS_BADGES } from "./aclgraph-analysis";
import { readingModels } from "./aclgraph-readings";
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
  it.each(ACLGRAPH_PROBLEMS)("connects every source and research path in $id to the problem view", problem => {
    const { container } = show("?view=analysis&problem=" + problem.id);
    const model = readingModels[problem.id];
    const cards = [...problem.papers, ...problem.prs];
    const shelf = within(screen.getByRole("region", { name: "本题证据" }));
    const picker = screen.getByRole("combobox", { name: "按材料定位" });
    expect(shelf.getAllByRole("button")).toHaveLength(cards.length);
    expect(new Set(model.works.map(work => work.cardId))).toEqual(new Set(cards.map(card => card.id)));
    fireEvent.click(screen.getByRole("button", { name: "单项工作对照" }));
    for (const card of cards) {
      const tile = container.querySelector<HTMLButtonElement>(`.acl-summary-card[data-card-id="${card.id}"]`)!;
      if (card.kind === "paper") expect(tile.textContent).toContain(card.venueOrYear);
      else expect(tile.textContent).toContain("#" + card.number);
      expect(tile.textContent).toContain(card.title);
      expect(tile.textContent).toContain(card.kind === "paper" ? READ_DEPTH_BADGES[card.readDepth].label : (card.state === "closed" ? formatPrStateBadge(card.state) : VLLM_STATUS_BADGES[card.vllmStatus]).label);
      fireEvent.click(tile);
      expect(screen.getByRole("dialog").textContent).toContain(card.title);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(document.activeElement).toBe(tile);
      fireEvent.change(picker, { target: { value: card.id } });
      const work = model.works.find(item => item.cardId === card.id)!;
      const graph = container.querySelector(".acl-object-board")!;
      expect(graph.querySelectorAll("[data-object-id]")).toHaveLength(work.objects.length);
      const ids = new Set(work.objects.map(node => node.id));
      for (const link of work.relations) expect(ids.has(link.from) && ids.has(link.to)).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: work.states[1] }));
      expect(container.querySelector(".acl-object-effect")?.textContent).toContain(work.effect[1]);
    }
    for (const path of model.research) {
      fireEvent.click(screen.getByRole("button", { name: "在机制图中定位：" + path.question }));
      expect((picker as HTMLSelectElement).value).toBe(path.source);
      expect(container.querySelector("[data-relation][aria-pressed=true]")?.getAttribute("data-relation")).toBe(path.entry);
      expect(container.querySelectorAll("[data-relation][data-linked=true]")).toHaveLength(Object.keys(path.annotations).length);
    }
  });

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
    expect(container.querySelector(".acl-reading-heading")?.textContent).toContain("地址没变，为什么重放还能读错？");
    expect(container.querySelector(".acl-gap-panel")).toBeNull();
    expect(document.activeElement?.id).toBe("acl-problem-heading-p2");

    fireEvent.click(within(screen.getByRole("navigation", { name: "相邻问题" })).getByRole("link", { name: /下一题/ }));
    expect(screen.getByLabelText("当前查询参数").textContent).toBe("?view=analysis&problem=p3");
    expect(container.querySelector("#acl-existing-p3")).toBeTruthy();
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

  it("distinguishes retained rows from consumed rows and opens evidence from both entry points", () => {
    show("?view=analysis&problem=p2");
    fireEvent.click(screen.getByText(/缩批示例 · 四行/));
    const figure = screen.getByRole("figure", { name: /重放前要核对什么/ });
    const controls = within(figure).getByRole("group", { name: "选择重放场景" });
    expect(within(figure).getAllByText("旧值跳过")).toHaveLength(2);
    fireEvent.click(within(controls).getByRole("button", { name: /越界误读/ }));
    expect(within(figure).getAllByText("旧值被读")).toHaveLength(2);
    fireEvent.click(within(controls).getByRole("button", { name: /第一轮/ }));
    expect(within(figure).getAllByText("本轮有效")).toHaveLength(4);

    fireEvent.click(within(figure).getByRole("button", { name: "PolyGraph" }));
    expect(within(figure).getByText("有序发布本轮计划")).toBeTruthy();
    expect(within(figure).getByText(/单卡合成工作负载/)).toBeTruthy();
    fireEvent.click(within(figure).getByRole("button", { name: "Ascend #22156" }));
    expect(within(figure).getByText("三组行数一致")).toBeTruthy();
    fireEvent.click(within(figure).getByRole("button", { name: "打开 Ascend #22156 证据详情" }));
    expect(screen.getByRole("dialog").textContent).toContain("#22156");
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "跳到本题证据" }));
    expect(document.activeElement?.id).toBe("acl-reading-evidence-p2");
    const evidence = screen.getByRole("region", { name: "本题证据" });
    expect(within(evidence).getAllByRole("button")).toHaveLength(8);
    fireEvent.click(within(evidence).getByRole("button", { name: /#52440/ }));
    expect(screen.getByRole("dialog").textContent).toContain("#52440");
  });

  it("maps the other replay checks to the corresponding works and boundaries", () => {
    show("?view=analysis&problem=p2");
    fireEvent.click(screen.getByText(/缩批示例 · 四行/));
    const figure = within(screen.getByRole("figure", { name: /重放前要核对什么/ }));
    const stages = within(figure.getByRole("group", { name: "选择重放检查点" }));
    fireEvent.click(stages.getByRole("button", { name: "核对地址绑定" }));
    expect(figure.getByText(/开放提案，范围是调试模式的全图/)).toBeTruthy();
    fireEvent.click(figure.getByRole("button", { name: "MoonBright" }));
    expect(figure.getByText(/新址走快速映射/)).toBeTruthy();
    fireEvent.click(stages.getByRole("button", { name: "等待本轮完成" }));
    expect(figure.getByText("在既有屏障前清零")).toBeTruthy();
    fireEvent.click(stages.getByRole("button", { name: "刷新本轮值" }));
    expect(figure.getByText("刷新稳定参数槽")).toBeTruthy();
  });

  it("connects the research narrative, intervention and observable outcome in P5", () => {
    show("?view=analysis&problem=p5");
    fireEvent.click(screen.getByRole("button", { name: "要服务多少次请求才能收回准备成本？" }));
    expect(document.activeElement?.id).toBe("acl-existing-p5");
    expect(screen.getByText("重放 · 请求命中后的节省")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "共享设备时能回收哪些资源？" }));
    expect(screen.getByText("归还 · 核对归还的分配")).toBeTruthy();
    const figure = screen.getByRole("figure", { name: "现有工作改了哪些环节？" });
    const graph = within(figure);
    const board = graph.getByRole("group", { name: "实例生命周期对象与关系" });
    const nodes = [...board.querySelectorAll("[data-node]")];
    const edges = [...board.querySelectorAll("[data-relation]")];
    expect(nodes).toHaveLength(9);
    expect(edges).toHaveLength(9);
    for (const [source, expected, kind] of [
      ["paper-kabakibo2026breakingice", "capture", "观测"],
      ["pr-vllm-ascend-22754", "reuse", "pr"],
    ]) {
      fireEvent.change(graph.getByRole("combobox", { name: "按材料定位" }), { target: { value: source } });
      expect(board.querySelector("[data-relation][aria-pressed=true]")?.getAttribute("data-relation")).toBe(expected);
      expect(graph.getByText(kind, { selector: "h4 span" })).toBeTruthy();
      expect([...board.querySelectorAll("[data-node]")]).toEqual(nodes);
      expect([...board.querySelectorAll("[data-relation]")]).toEqual(edges);
    }
    fireEvent.click(graph.getByRole("button", { name: "设备内存池" }));
    expect(board.querySelector("[data-relation=release]")?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(graph.getByRole("button", { name: "服务实例 · 排空 · 引擎关闭入口" }));
    expect(graph.getByText(/尚未直接验证/)).toBeTruthy();
    expect(graph.getByText(/最后一个使用者已经退出/)).toBeTruthy();
    expect((graph.getByRole("button", { name: "单项工作对照" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("opens P5 evidence in one step, scopes the claim to its entry and restores focus", () => {
    show("?view=analysis&problem=p5");
    const overview = within(screen.getByRole("region", { name: "冷启动、恢复与回收难在哪？" }));
    for (const title of [/问题背景/, /^现有工作$/, /^仍有不足$/, /研究机会/]) {
      expect(overview.getByRole("heading", { name: title })).toBeTruthy();
    }
    const figure = within(screen.getByRole("figure", { name: "现有工作改了哪些环节？" }));
    fireEvent.change(figure.getByRole("combobox", { name: "按材料定位" }), { target: { value: "paper-zeng2025medusa" } });
    expect(figure.getByRole("heading", { level: 4, name: /现有工作/ })).toBeTruthy();
    expect(figure.getByRole("heading", { name: "仍有不足" })).toBeTruthy();
    expect(figure.getByText("一种探索思路").closest("details")?.open).toBe(true);
    const opener = figure.getByRole("button", { name: "打开 Medusa 工作详情" });
    expect(opener.closest("details")).toBeNull();
    fireEvent.click(opener);
    const modal = within(screen.getByRole("dialog", { name: "Medusa" }));
    expect(modal.getByRole("heading", { name: "持久化产物 → 图构建器" })).toBeTruthy();
    expect(modal.getByText(/47%。这是优化前/)).toBeTruthy();
    expect(within(modal.getByRole("region", { name: "材料证据摘要" })).getByText(/平均降低 42.5%/)).toBeTruthy();
    expect(modal.getByRole("link", { name: "打开论文" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(opener);
    const row = within(screen.getByRole("region", { name: "本题证据" })).getByRole("button", { name: /Medusa/ });
    fireEvent.click(row);
    expect(within(screen.getByRole("dialog")).getByRole("heading", { name: "对第五题的贡献" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭卡片详情" }));
    expect(document.activeElement).toBe(row);
  });

  it("compares the same shutdown objects and changes the workspace-to-pool relationship", () => {
    show("?view=analysis&problem=p5");
    const figure = screen.getByRole("figure", { name: "现有工作改了哪些环节？" });
    const graph = within(figure);
    fireEvent.click(graph.getByRole("button", { name: "单项工作对照" }));
    expect(graph.queryByRole("group", { name: "实例生命周期对象与关系" })).toBeNull();
    expect(figure.querySelector(".acl-object-comparison + .acl-relation-story")).toBeTruthy();
    const objects = [...figure.querySelectorAll("[data-object-id]")];
    expect(objects).toHaveLength(5);
    expect(graph.getByText("1 块 · 32 MiB")).toBeTruthy();
    expect(figure.querySelector(".acl-object-line-label[data-tone=warning]")).toBeTruthy();
    fireEvent.click(graph.getByRole("button", { name: "修复后关闭" }));
    expect([...figure.querySelectorAll("[data-object-id]")]).toEqual(objects);
    expect(graph.getByText("0 块")).toBeTruthy();
    fireEvent.click(graph.getByRole("button", { name: "在系统图中定位" }));
    expect(graph.getByRole("button", { name: "系统机制图" }).getAttribute("aria-pressed")).toBe("true");
    expect(graph.getByText("清理 · 识别资源持有者")).toBeTruthy();
    fireEvent.click(graph.getByRole("button", { name: "单项工作对照" }));
    expect(graph.getByRole("button", { name: "修复后关闭" }).getAttribute("aria-pressed")).toBe("true");
    expect(figure.querySelector(".acl-object-line-label[data-tone=warning]")).toBeNull();
    expect([...figure.querySelectorAll(".acl-object-line-label[data-tone=active]")].map(node => node.textContent)).toContain("归还活跃块");
    fireEvent.click(graph.getByRole("button", { name: "打开 vLLM #67279 工作详情" }));
    expect(screen.getByRole("dialog").textContent).toContain("#67279");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(screen.getByRole("region", { name: "本题证据" })).getAllByRole("button")).toHaveLength(8);
  });

  it("shows dependencies and evidence appropriate to each lifecycle stage", () => {
    show("?view=analysis&problem=p5");
    const figure = within(screen.getByRole("figure", { name: "现有工作改了哪些环节？" }));
    const select = figure.getByRole("combobox", { name: "按材料定位" });
    fireEvent.change(select, { target: { value: "paper-liu2026foundry" } });
    fireEvent.click(figure.getByRole("button", { name: "单项工作对照" }));
    fireEvent.click(figure.getByRole("button", { name: "从归档恢复" }));
    expect(figure.getByText(/新进程 CUDA 上下文/)).toBeTruthy();
    expect(figure.getByText("1.7–1.8 秒")).toBeTruthy();
    fireEvent.change(select, { target: { value: "pr-vllm-ascend-22754" } });
    fireEvent.click(figure.getByRole("button", { name: "单项工作对照" }));
    fireEvent.click(figure.getByRole("button", { name: "版本或设备失配" }));
    expect(figure.getByText(/启动需要支付重新编译的成本/)).toBeTruthy();
    expect(figure.getByText(/这是已关闭的提案/)).toBeTruthy();
    fireEvent.change(select, { target: { value: "pr-vllm-ascend-21921" } });
    expect(figure.getByText("155 毫秒")).toBeTruthy();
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
