import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import topicIndex from "../../public/word-reports/topics.json";
import { experts } from "./rsi-experts.json";
import RsiSupport from "./RsiSupport";
import { prepareHydration } from "./reader-pages";
import DocxPreview from "./DocxPreview";

function guide(search = "") {
  return renderToStaticMarkup(<MemoryRouter initialEntries={["/rsi-support" + search]}><RsiSupport /></MemoryRouter>);
}

afterEach(() => vi.unstubAllEnvs());

it("opens from the primary navigation without fetching an archive", async () => {
  await prepareHydration("/rsi-support");
  const html = renderToStaticMarkup(<MemoryRouter initialEntries={["/rsi-support"]}><DocxPreview /></MemoryRouter>);
  expect(html).toContain('href="/rsi-support"');
  expect(html).toContain('<h1>RSI Support</h1>');
  expect(html).toContain("sage_lookup");
});

it.each(["enabled", "public"])("uses the live reader tools in %s mode", mode => {
  vi.stubEnv("VITE_WORKBENCH_MODE", mode);
  const html = guide();
  const host = mode === "enabled" ? "" : "https://workbench.sage.org.ai";
  for (const hash of ["lookup", "mcp", "mcp-reference"]) expect(html).toContain('href="' + host + "/reports#" + hash + '"');
  expect(html).toContain("https://workbench.sage.org.ai/api/reader/lookup");
  expect(html).toContain("Origin: https://workbench.sage.org.ai");
});

it("opens each expert by ID, links to published topics and tolerates unknown selections", () => {
  const paths = new Set([...topicIndex.topics.map(topic => "/topics/" + topic.id), "/topics/pipeline-reordering"]);
  expect(guide("?expert=unknown")).toEqual(guide());
  expect(new Set(experts.map(item => item.id)).size).toBe(experts.length);
  for (const expert of experts) {
    const html = guide("?expert=" + expert.id);
    expect(html).toContain(expert.when);
    for (const entry of expert.entries) {
      const url = new URL(entry.path, "https://workbench.sage.org.ai");
      expect(paths.has(url.pathname)).toBe(true);
      expect(url.searchParams.get("problem")).toBeTruthy();
      expect(html).toContain(entry.path.replaceAll("&", "&amp;"));
    }
  }
});
