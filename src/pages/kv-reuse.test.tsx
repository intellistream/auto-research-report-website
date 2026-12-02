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

  it("recomputes whole-block reuse and the uncached tail", () => {
    open("/topics/kv-reuse");
    expect(screen.getByText(/共有 10 个相同 token，实际复用 8 个，仍需计算 4 个/)).toBeTruthy();
    fireEvent.change(screen.getByRole("slider"), { target: { value: "7" } });
    expect(screen.getByText(/实际复用 4 个，仍需计算 8 个/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByText(/实际复用 0 个，仍需计算 12 个/)).toBeTruthy();
  });

  it("describes the data moving on each route and links to the analysis", () => {
    open("/topics/kv-reuse");
    for (const [label, detail] of [
      ["路由到热副本", "转发请求"], ["同机跨实例", "同机 CPU 共享池"], ["跨节点回载", "远端节点的缓存"],
    ]) {
      const button = screen.getByRole("button", { name: label });
      fireEvent.click(button);
      expect(button.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByText(detail, { exact: true })).toBeTruthy();
    }
    expect(screen.getByRole("link", { name: "进入专题剖析" }).getAttribute("href")).toContain("problem=q1");
  });

  it("updates the common recovery point and distinguishes context changes from position shifts", () => {
    open("/topics/kv-reuse");
    const checkpoint = screen.getByRole("button", { name: "在位置 80 加存快照" });
    expect(checkpoint.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(checkpoint);
    expect(checkpoint.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/共同恢复位置 80/)).toBeTruthy();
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
