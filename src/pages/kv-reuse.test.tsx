// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import index from "../../public/word-reports/topics.json";
import modIndex from "../../public/group-research/index.json";
import TopicPages, { type TopicIndex } from "./TopicPages";
import { KvReuseTopicCard } from "./KvReuseTopic";
import { KV_PROBLEMS } from "./kv-reuse";
import { computeCommandSearchResults } from "../shell/CommandSearchModal";

function open(path: string) {
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/topics/:topicId" element={<TopicPages index={index as unknown as TopicIndex} />} />
  </Routes></MemoryRouter>);
}

describe("published KV reuse topic", () => {
  beforeEach(() => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it("leads from the principles guide to four research categories and their six analysis cases", () => {
    open("/topics/kv-reuse");
    expect(screen.queryByRole("navigation", { name: "四类研究问题" })).toBeNull();
    expect(screen.queryByText("SGLang")).toBeNull();
    expect(screen.getByRole("navigation", { name: "核心原理阅读步骤" })).toBeTruthy();
    const enter = screen.getByRole("link", { name: "进入专题剖析" });
    expect(enter.getAttribute("href")).toBe("/topics/kv-reuse?view=analysis");
    fireEvent.click(enter);
    const chapters = [
      ["跨请求共享与重复开销", ["SGLang", "ChunkAttention", "LazyAttention"], ["q1"]],
      ["上下文依赖与复用范围", ["CacheBlend", "EPIC", "KVLink", "RelayCaching", "CacheSlide", "DroidSpeak"], ["q6"]],
      ["缓存驻留与取回成本", ["CacheGen", "KVCache Cache in the Wild", "IMPRESS", "KVFlow", "Marconi"], ["q2", "q3", "q5"]],
      ["缓存局部性与负载均衡", ["Parrot", "Preble", "Mooncake", "LMetric"], ["q4"]],
    ] as const;
    const navigation = within(screen.getByRole("navigation", { name: "四类研究问题" }));
    expect(navigation.getAllByRole("button").map(button => button.textContent)).toEqual(chapters.map(([name]) => name));
    for (const [name, papers, problemIds] of chapters) {
      fireEvent.click(navigation.getByRole("button", { name }));
      expect(navigation.getByRole("button", { name }).getAttribute("aria-pressed")).toBe("true");
      const chapter = within(document.getElementById("kv-research-panel")!);
      expect(within(chapter.getByRole("list")).getAllByRole("link").filter(link => link.hasAttribute("target")).map(link => link.textContent)).toEqual(papers);
      const links = within(chapter.getByRole("navigation", { name: name + "的案例" })).getAllByRole("link");
      expect(links.map(link => link.getAttribute("href"))).toEqual(problemIds.map(id => "/topics/kv-reuse?view=analysis&problem=" + id));
    }
  });

  it("restores a research category and finds readings without a full evidence card", () => {
    open("/topics/kv-reuse?view=analysis&category=context");
    expect(screen.getByRole("button", { name: "上下文依赖与复用范围" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "KVLink" } });
    const matches = within(screen.getByRole("navigation", { name: "匹配的代表论文" }));
    expect(matches.getByRole("link", { name: "KVLink" }).getAttribute("href")).toContain("neurips.cc");
  });

  it("appends only the current token after prefill and shows what a prefix hit saves", () => {
    open("/topics/kv-reuse");
    const trace = within(screen.getByRole("figure", { name: "跟着「保修多久？」走一遍" }));
    expect(trace.getAllByText("写入 K/V")).toHaveLength(3);
    fireEvent.click(trace.getByRole("button", { name: "处理「两」" }));
    expect(trace.getAllByText("已有 K/V")).toHaveLength(3);
    expect(trace.getAllByText("写入 K/V")).toHaveLength(1);
    expect(trace.getByText("「年」")).toBeTruthy();
    fireEvent.click(trace.getByRole("button", { name: "处理「年」" }));
    expect(trace.getAllByText("已有 K/V")).toHaveLength(4);
    expect(trace.getByText("「。」")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "缓存仍在本机" }));
    expect(screen.getByText("读取已有 KV")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "缓存已回收" }));
    expect(screen.getByText("重算手册 KV")).toBeTruthy();
    expect(screen.getByText("首 token 20 ms · 回答结束 60 ms")).toBeTruthy();
  });

  it("keeps transfer and routing estimates with their respective research categories", () => {
    open("/topics/kv-reuse?view=analysis");
    fireEvent.click(screen.getByRole("button", { name: "缓存驻留与取回成本" }));
    fireEvent.click(screen.getByText("估算取回与重算的用时"));
    expect(screen.getByText("67.5 ms")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "2 GiB/s" }));
    expect(screen.getByText("130 ms")).toBeTruthy();
    expect(screen.getByText(/可早 50 ms/).textContent).toContain("本机重算");
    fireEvent.click(screen.getByRole("button", { name: "缓存局部性与负载均衡" }));
    fireEvent.click(screen.getByText("估算排队与本地命中的取舍"));
    expect(screen.getByText("20 ms")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "长队列 · 100 ms" }));
    expect(screen.getByText("105 ms")).toBeTruthy();
    expect(screen.getByText(/可早 25 ms/).textContent).toContain("去空闲的 B");
  });

  it("recomputes whole-block reuse and the uncached tail", () => {
    open("/topics/kv-reuse");
    expect(screen.getByText(/共有 10 个相同 token，实际复用 8 个，仍需计算 4 个/)).toBeTruthy();
    fireEvent.change(screen.getByRole("slider"), { target: { value: "7" } });
    expect(screen.getByText(/实际复用 4 个，仍需计算 8 个/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByText(/实际复用 0 个，仍需计算 12 个/)).toBeTruthy();
  });

  it("describes the data moving on each route in the locality research category", () => {
    open("/topics/kv-reuse?view=analysis");
    fireEvent.click(screen.getByRole("button", { name: "缓存局部性与负载均衡" }));
    fireEvent.click(screen.getByText("沿路径看一次：移动请求，还是移动 KV？"));
    for (const [label, detail] of [
      ["路由到热副本", "转发请求"], ["同机跨实例", "同机 CPU 共享池"], ["跨节点回载", "远端节点的缓存"],
    ]) {
      const button = screen.getByRole("button", { name: label });
      fireEvent.click(button);
      expect(button.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByText(detail, { exact: true })).toBeTruthy();
    }
  });

  it("updates the common recovery point and distinguishes context changes from position shifts", () => {
    open("/topics/kv-reuse?view=analysis");
    fireEvent.click(screen.getByRole("button", { name: "缓存驻留与取回成本" }));
    fireEvent.click(screen.getByText("混合模型还要保留哪些状态？"));
    const checkpoint = screen.getByRole("button", { name: "在位置 80 加存快照" });
    expect(checkpoint.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(checkpoint);
    expect(checkpoint.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/共同恢复位置 80/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "上下文依赖与复用范围" }));
    fireEvent.click(screen.getByText("对照：只换前文，或同时移动文档位置"));
    const longer = screen.getByRole("button", { name: "D 比 B 长 2 个 token" });
    fireEvent.click(longer);
    expect(screen.getByText("前文和位置都变了。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "等长替换" }));
    expect(screen.getByText("位置相同，前文已经改变。")).toBeTruthy();
  });

  it("renders the counts of all three repositories beside the ratio bar", () => {
    const { container } = render(<MemoryRouter><ul><KvReuseTopicCard /></ul></MemoryRouter>);
    expect(Array.from(container.querySelectorAll(".topic-directory-counts strong"), n => n.textContent)).toEqual(["9", "1", "2"]);
    expect(container.querySelectorAll(".topic-directory-ratio span")).toHaveLength(3);
  });

  it("keeps the network and answer-quality measurements attached to their own questions", () => {
    open("/topics/kv-reuse?view=analysis&problem=q5");
    const transfer = screen.getByText("≈ 3.7 s").closest("section");
    const quality = screen.getByText("39%", { exact: true }).closest("section");
    expect(transfer?.id).toBe("problem-q5");
    expect(quality?.id).toBe("problem-q6");
    expect(quality?.textContent).toContain("约 2.5×");
  });

  it("connects each evidence figure to cards in the same problem", () => {
    open("/topics/kv-reuse?view=analysis");
    for (const problem of KV_PROBLEMS) {
      const figure = document.querySelector(`#problem-${problem.id} .kv-evidence`);
      expect(figure?.querySelector("figcaption")?.textContent).toBeTruthy();
      const links = Array.from(figure!.querySelectorAll<HTMLAnchorElement>('a[href*="card="]'));
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) {
        const params = new URL(link.href).searchParams;
        expect(params.get("problem")).toBe(problem.id);
        expect([...problem.papers, ...problem.prs].some(card => card.id === params.get("card"))).toBe(true);
      }
    }
    expect(screen.getByText("663.84 µs")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "共享 0 token" }));
    expect(screen.getByText("1,400.17 µs")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "ChunkAttention 表 3" }));
    expect(screen.getByRole("dialog").textContent).toContain("ChunkAttention");
  });

  it("opens a shared card in its actual problem even with a conflicting problem parameter", () => {
    open("/topics/kv-reuse?view=analysis&problem=q1&card=pr-6521");
    expect(screen.getByRole("dialog").textContent).toContain("片段命中后跳过重复写回");
  });

  it("links a PR to the matching archived daily section and version", () => {
    open("/topics/kv-reuse?view=analysis&card=pr-66176");
    const row = index.topics.find(t => t.id === "kv-reuse")!.entries.find(e => e.workId.endsWith("#66176"))!;
    const link = screen.getByRole("link", { name: /站内日报/ });
    expect(link.getAttribute("href")).toBe("/reports/" + row.day + "?version=" + row.version + "&section=" + row.number);
  });

  it("restores the selected question and links all six MODs to their reviewed snapshot and evidence cards", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(modIndex));
    open("/topics/kv-reuse?view=analysis&part=group-mods&modProblem=q4");
    const region = within(screen.getByRole("region", { name: "相关组内 MOD" }));
    const initialQuestion = await region.findByRole("button", { name: /^Q4 / });
    expect(initialQuestion.getAttribute("aria-pressed")).toBe("true");
    expect(region.getByRole("heading", { level: 3 }).textContent).toMatch(/Prefix Router/);

    for (const [question, componentId, cardId] of [
      ["1", "kv-materialization-arrival-control", "pr-66176"],
      ["2", "gdn-state-codec", "paper-marconi"],
      ["3", "bidkv", "pr-54625"],
      ["4", "prefix-router-migration", "pr-371"],
      ["5", "pegaflow-vllm-connectors", "paper-mooncake"],
      ["6", "simllm-migration", "paper-cache-craft"],
    ]) {
      fireEvent.click(region.getByRole("button", { name: new RegExp(`^Q${question} `) }));
      const modLink = within(region.getByRole("heading", { level: 3 })).getByRole("link");
      expect(modLink.getAttribute("href")).toBe(`/group-mods/${componentId}?view=overview&snapshot=${modIndex.currentSnapshotId}`);
      expect(region.getByRole("link", { name: /专题卡/ }).getAttribute("href")).toBe(`/topics/kv-reuse?view=analysis&problem=q${question}&card=${cardId}`);
      if (question === "3") {
        expect(region.getByRole("link", { name: /登记对照/ }).getAttribute("href")).toBe(
          `/group-mods/kv-materialization-arrival-control?view=compare&snapshot=${modIndex.currentSnapshotId}&relation=rel-kvm-54625`,
        );
      }
    }
  });

  it("omits measurements when their reviewed snapshot has been withdrawn", async () => {
    const withdrawn = { ...modIndex, snapshots: modIndex.snapshots.map(row => ({ ...row, withdrawn: true })) };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(withdrawn));
    open("/topics/kv-reuse?view=analysis&part=group-mods");
    const region = within(screen.getByRole("region", { name: "相关组内 MOD" }));
    await region.findByText(/快照已更新/);
    expect(region.queryByRole("link", { name: /专题卡/ })).toBeNull();
    expect(region.getByRole("link", { name: /组内 MOD 目录/ }).getAttribute("href")).toBe("/group-mods");
  });

  it("filters by PR identity even when a question cites the same number in its introduction", () => {
    open("/topics/kv-reuse?view=analysis");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "#66176" } });
    const cards = document.querySelectorAll("[data-card-id]");
    expect(Array.from(cards, card => card.getAttribute("data-card-id"))).toEqual(["pr-66176"]);
  });

  it("opens a category's case even if the previous search hid it", () => {
    open("/topics/kv-reuse?view=analysis");
    const search = screen.getByRole("searchbox") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "#66176" } });
    expect(document.getElementById("problem-q6")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "上下文依赖与复用范围" }));
    fireEvent.click(screen.getByRole("link", { name: "换前文后的片段复用" }));
    expect(search.value).toBe("");
    expect(document.getElementById("problem-q6")).toBeTruthy();
  });

  it("places KV last in the topic search list with a loaded or pending index", () => {
    const kv = index.topics.find(topic => topic.id === "kv-reuse")!;
    const rest = index.topics.filter(topic => topic.id !== kv.id);
    for (const topics of [undefined, [kv, ...rest]]) {
      const results = computeCommandSearchResults({ query: "", category: "topic", topics,
        days: [], deduplicatedPRs: [], mods: [], aclProblems: [] });
      const topicResults = results.filter(row => row.to.startsWith("/topics/"));
      expect(topicResults.at(-1)?.to).toBe("/topics/kv-reuse");
    }
  });

  it("finds the KV topic while the published index is loading", () => {
    const results = computeCommandSearchResults({ query: "KV 复用", category: "topic", days: [],
      deduplicatedPRs: [], mods: [], aclProblems: [] });
    expect(results.some(row => row.to === "/topics/kv-reuse")).toBe(true);
  });

  it("agrees with the published index and finds each PR in its own problem", () => {
    const topic = index.topics.find(t => t.id === "kv-reuse")!;
    const cards = KV_PROBLEMS.flatMap(p => p.prs);
    expect(new Set(cards.map(c => c.prId)).size).toBe(topic.counts.total);
    expect(KV_PROBLEMS).toHaveLength(6);
    for (const p of KV_PROBLEMS) {
      expect(p.papers.length).toBeGreaterThan(0);
      expect(p.prs.length).toBeGreaterThan(0);
      for (const c of p.prs) {
        const hits = computeCommandSearchResults({ query: "#" + c.number, category: "topic", days: [],
          topics: [topic], deduplicatedPRs: [], mods: [], aclProblems: [] });
        expect(hits.map(h => h.to)).toEqual(["/topics/kv-reuse?view=analysis&problem=" + p.id]);
      }
    }
  });
});
