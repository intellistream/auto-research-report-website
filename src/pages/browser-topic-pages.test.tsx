// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import DocxPreview from "./DocxPreview";

const loaded = vi.hoisted(() => new Set<string>());
vi.mock("../shell/SiteLayout", () => ({ default: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("./AclGraphGuide", () => {
  loaded.add("acl");
  return { default: () => <p>ACL reader</p> };
});
vi.mock("./AclGraphAnalysisPage", () => {
  loaded.add("analysis");
  return { default: () => <p>ACL analysis</p> };
});
vi.mock("./KvReuseTopic", () => {
  loaded.add("kv");
  return { default: () => <p>KV reader</p> };
});
vi.mock("./PublicTopicVersion", () => ({
  default: ({ version }: { version: string }) => <p>Pinned {version}</p>,
}));
vi.mock("../features/group-mods/RelatedGroupMods", () => ({ ArchivedRelatedGroupMods: () => null }));
vi.mock("./PipelineReorderingTopic", () => ({ default: () => <p>Pipeline reader</p> }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open(path: string) {
  render(<MemoryRouter initialEntries={["/topics/" + path]}><DocxPreview /></MemoryRouter>);
}

it("starts the matching chunk before the index resolves, but still verifies publication", async () => {
  let finish!: (response: Response) => void;
  const index = new Promise<Response>(resolve => { finish = resolve; });
  const fetcher = vi.fn(() => index);
  vi.stubGlobal("fetch", fetcher);
  open("aclgraph");
  await waitFor(() => expect(loaded.has("acl")).toBe(true));
  expect(loaded.has("analysis")).toBe(false);
  expect(loaded.has("kv")).toBe(false);
  expect(fetcher).toHaveBeenCalledWith(expect.stringMatching(/topics\.json$/), expect.objectContaining({cache: "no-cache"}));
  expect(screen.queryByText("ACL reader")).toBeNull();
  finish(Response.json({schemaVersion: 2, topics: [{id: "aclgraph", entries: []}]}));
  expect(await screen.findByText("ACL reader")).toBeTruthy();
});

it("resolves historical links without loading the current topic", async () => {
  vi.stubGlobal("fetch", async () => Response.json({schemaVersion: 2, topics: [{id: "kv-reuse", entries: []}]}));
  open("kv-reuse?view=report&version=old");
  expect(await screen.findByText("Pinned old")).toBeTruthy();
  expect(loaded.has("kv")).toBe(false);
});

it("keeps the self-contained pipeline reader independent of the catalog", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  open("pipeline-reordering");
  expect(await screen.findByText("Pipeline reader")).toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();
});
