import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it } from "vitest";
import index from "../../public/word-reports/topics.json";
import material from "../../topics/slo-inference-execution/problems.json";
import TopicPages, { type TopicIndex } from "./TopicPages";
import { getAclGraphAnalysisStats, loadProblems } from "./aclgraph-analysis";

const id = "slo-inference-execution";
const path = "/topics/" + id;
function render(url: string) {
  return renderToStaticMarkup(<MemoryRouter initialEntries={[url]}><Routes>
    <Route path="/topics/:topicId?" element={<TopicPages index={index as unknown as TopicIndex} />} />
  </Routes></MemoryRouter>);
}

describe("SLO execution topic", () => {
  it("links the topic and counts the underlying PRs", () => {
    const stats = getAclGraphAnalysisStats(loadProblems([material]));
    expect(index.topics.find(row => row.id === id)?.counts).toMatchObject({
      total: stats.prs, byRepository: { vllm: stats.upstreamPrs, "vllm-ascend": stats.ascendPrs },
    });
    expect(render("/topics")).toContain(path + "?view=analysis");
  });

  it("gives every problem an evidence comparison and every paper a guide entry", () => {
    const guide = render(path);
    const analysis = render(path + "?view=analysis");
    for (const topicProblem of material) {
      expect(guide).toContain("problem=" + topicProblem.id);
      for (const paper of topicProblem.papers) {
        expect(guide).toContain("card=" + paper.id);
        if (paper.publicationStatus === "preprint") {
          expect(paper.venueTier).toBe("preprint");
          expect(paper.url).toMatch(/^https:\/\/arxiv\.org\/abs\/\d{4}\.\d{4,5}v\d+$/);
        } else {
          expect(paper.publicationStatus).toBe("accepted");
          expect(["peer_reviewed", "top_venue", "ccf_a"]).toContain(paper.venueTier);
        }
      }
    }
    expect(analysis.match(/aria-label="机制与对照"/g)).toHaveLength(material.length);
  });

  it.each(["papers", "prs"] as const)("opens the matching source for a %s deep link", kind => {
    const problem = material.find(row => row[kind].length)!;
    const card = problem[kind][0];
    const html = render(path + "?view=analysis&problem=" + problem.id + "&card=" + card.id);
    expect(html).toContain('role="dialog"');
    expect(html).toContain(card.evidenceRefs[0].sourceUrl);
  });
});
