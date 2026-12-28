import { describe, expect, it } from "vitest";
import { dailyCardInput } from "./public-project-evidence";
import { prepareDaily } from "./daily-report-projection";
import { resolvePublicSelection } from "./public-content-source";
import { publicCardCatalog } from "../features/reader/public-card-evidence";
import { ACLGRAPH_PROBLEMS } from "./aclgraph-problems";
import { pdProblems } from "./pd-disaggregation-data";
import type { Report } from "./report-preview-data";
import sample from "../../scripts/tests/fixtures/daily-report-v05/sample.website.json";

describe("fixed public source pin inputs", () => {
  it("uses the real daily text projection and Unicode coordinates, preserving conditions and boundaries", () => {
    const report = { day: "2026-12-29", sha256: "a".repeat(64), intro: [], sections: [{ key: "papers", blocks: [
      { kind: "entry", number: "P1", title: "FreeToken", workId: "paper:2608.16157v1", paragraphs: [
        [{ text: "问题：Graph 😀 fixture" }], [{ text: "效果与边界：仅 CUDA" }],
      ] },
    ] }] } as unknown as Report;
    const input = dailyCardInput(report, "P1");
    const resolved = resolvePublicSelection({ kind: "daily", id: report.day, version: report.sha256 }, prepareDaily(report).blocks, { dailyReportId: input.sourceKey, anchor: input.locator.section! });
    expect(resolved.highlightText).toBe("Graph 😀 fixture\n仅 CUDA");
    expect(input).toMatchObject({ pinnedRevision: report.sha256, readDepth: "metadata" });
    expect(input.limitations).toContain("日报摘录；论文阅读范围未提供。");
    expect(() => dailyCardInput(report, "P99")).toThrow();
  });
  it("keeps v2 experiment supplements and all three narrative spans in the pinned report", () => {
    const report = structuredClone(sample) as unknown as Report;
    const entry = report.sections.flatMap(section => section.blocks).find(block => block.kind === "entry");
    if (!entry || entry.kind !== "entry" || !entry.structured || !entry.supplements) throw Error("fixture");
    entry.supplements.push({ kind: "experiment_setup", position: "after", text: "A100 fixture only" });
    entry.paragraphs.splice(-1, 0, [{ text: "A100 fixture only" }]);
    const input = dailyCardInput(report, entry.number);
    const resolved = resolvePublicSelection({ kind: "daily", id: report.day, version: report.sha256 }, prepareDaily(report).blocks, { dailyReportId: input.sourceKey, anchor: input.locator.section! });
    for (const text of Object.values(entry.structured)) expect(resolved.highlightText).toContain(text);
    expect(input.limitations).toContain("实验条件：A100 fixture only");
    expect(input.limitations).toContain(entry.structured.effect_and_boundary);
  });
  it("seals real ACL and PD source metadata without upgrading FreeToken or fabricating structured conditions", () => {
    const catalog = publicCardCatalog({ aclgraph: ACLGRAPH_PROBLEMS, "pd-disaggregation": pdProblems });
    const card = catalog.cards.find(card => card.paperIdentity.arxivId === "2608.16157")!;
    expect(card).toMatchObject({ paperIdentity: { version: 1 }, readDepth: "sections" });
    expect(card.references[0].section).toContain("§3.3"); expect(card.references[0].section).toContain("§4.1");
    expect(card.limitations.join(" ")).toContain("CANN"); expect(card.conditions.unknownFields).toHaveLength(8);
    expect(card.content?.scope).toBe("editorial_card");
    expect(card.content?.excerpts[0]).toMatchObject({ refId: card.references[0].refId });
    expect(card.content?.excerpts[0].text).toContain("CUDA");
    expect(card.content?.paragraphs.length).toBeGreaterThan(2);
    expect(catalog.cards.every(card => card.content?.paragraphs.every(text => typeof text === "string"))).toBe(true);
    expect(catalog.cards.some(card => card.sourceKey.startsWith("card:pd-disaggregation:"))).toBe(true);
    expect(new Set(catalog.cards.map(card => card.sourceKey)).size).toBe(catalog.cards.length);
  });
  it("resolves the actual sealed ACL/PD catalog through the Python evidence contract", async () => {
    const childModule = "node:child_process", processModule = "node:process";
    const [{ execFileSync }, { default: process }] = await Promise.all([import(childModule), import(processModule)]);
    const script = `import sys,json,hashlib,tempfile
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,'server/src')
from fastapi import HTTPException
from research_workbench.public_content_source import PublicSourceResolver
from research_workbench.project_evidence.public_cards import resolve_public_card
from research_workbench.agent_runtime.card_evidence import read_body,NOTICE
from research_workbench.research_contracts import EvidenceLocator,ProjectEvidenceItem
raw=sys.stdin.buffer.read(); doc=json.loads(raw); rev=hashlib.sha256(raw).hexdigest(); count=0; unknown=0; bodies=0; excerpts=0
with tempfile.TemporaryDirectory() as folder:
 root=Path(folder).resolve(); (root/'card-evidence').mkdir(); files={}
 for name,data in {f'card-evidence/{rev}.json':raw,'card-evidence/index.json':json.dumps(dict(version=rev,sourceKeys=[r['sourceKey'] for r in doc['cards']])).encode()}.items():
  (root/name).write_bytes(data); files[name]=dict(size=len(data),sha256=hashlib.sha256(data).hexdigest())
 public=PublicSourceResolver(SimpleNamespace(directory=root,files=files))
 for card in doc['cards']:
  loc=EvidenceLocator(page=None,section=None,locationId=None,parseVersion=None)
  try: p=resolve_public_card(public,card['sourceKey'],rev,loc)
  except HTTPException as e:
   assert e.status_code==422 and card['paperIdentity']['arxivId'] and card['paperIdentity']['version'] is None; unknown+=1; continue
  ProjectEvidenceItem(id='fixture',projectId='fixture',sourceKey=card['sourceKey'],pinnedRevision=rev,kind=p.kind,paperIdentity=p.identity,locator=p.locator,limitations=list(p.limitations),revision=1,**p.metadata); count+=1
  body=read_body(public,dict(sourceKey=card['sourceKey'],pinnedRevision=rev,locator=loc.model_dump()))
  assert body['scope']=='editorial_card' and NOTICE in body['excerpt'] and body['readDepth']==card['readDepth']; bodies+=1
  for ref in card['references']:
   selected=EvidenceLocator(page=None,section=ref['section'],locationId=ref['refId'],parseVersion=rev)
   part=read_body(public,dict(sourceKey=card['sourceKey'],pinnedRevision=rev,locator=selected.model_dump()))
   quote=next(row['text'] for row in card['content']['excerpts'] if row['refId']==ref['refId'])
   assert quote in part['excerpt'] and ref['section'] in part['title']; excerpts+=1
print(json.dumps(dict(valid=count,unknown=unknown,bodies=bodies,excerpts=excerpts)))`;
    const catalog = publicCardCatalog({ aclgraph: ACLGRAPH_PROBLEMS, "pd-disaggregation": pdProblems });
    const result = JSON.parse(execFileSync(process.env.RESEARCH_WORKBENCH_PYTHON || "python3", ["-c", script], { input: JSON.stringify(catalog), encoding: "utf8" }));
    expect(result.valid + result.unknown).toBe(catalog.cards.length);
    expect(result.valid).toBeGreaterThan(20);
    expect(result.bodies).toBe(result.valid); expect(result.excerpts).toBeGreaterThan(result.bodies);
  });
});
