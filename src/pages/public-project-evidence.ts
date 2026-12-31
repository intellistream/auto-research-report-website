import { readJson, type Report } from "./report-preview-data";
import { prepareDaily } from "./daily-report-projection";
import { encodePublicAnchor } from "./public-content-source";
import { unknownPaperConditions } from "../features/reader/paper-lookup";
import type { PublicCardEvidence } from "../features/reader/public-card-evidence";
import type { AddProjectEvidence } from "./workbench-project-evidence-api";

export type PublicEvidenceTarget = { kind: "topic"; card: Pick<PublicCardEvidence, "sourceKey" | "paperIdentity" | "title"> & Partial<PublicCardEvidence> }
  | { kind: "daily"; day: string; version: string; number: string };
const hashPattern = /^[a-f0-9]{64}$/;
export async function loadCardEvidence(version: string, signal: AbortSignal): Promise<PublicCardEvidence[]> {
  if (!hashPattern.test(version)) throw Error("原文版本不可用");
  const response = await fetch(`${import.meta.env.BASE_URL}card-evidence/${version}.json`, { signal, credentials: "omit", redirect: "error" });
  if (!response.ok) throw Error("原文版本不可用");
  const bytes = await response.arrayBuffer();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  if (digest !== version) throw Error("原文版本不一致");
  const document = JSON.parse(new TextDecoder().decode(bytes));
  if (document.schemaVersion !== 1 || !Array.isArray(document.cards)) throw Error("原文版本不可用");
  return document.cards;
}
export type PublicCardCatalog = { version: string; cards: PublicCardEvidence[] };
export async function loadPublicCardCatalog(signal: AbortSignal): Promise<PublicCardCatalog> {
  const response = await fetch(`${import.meta.env.BASE_URL}card-evidence/index.json`, { signal, credentials: "omit", cache: "no-store", redirect: "error" });
  if (!response.ok) throw Error("公开论文目录暂不可用");
  let index: { version?: unknown; sourceKeys?: unknown };
  try { index = await response.json(); } catch { throw Error("公开论文目录不可用"); }
  if (!index || typeof index !== "object" || typeof index.version !== "string" || !hashPattern.test(index.version)
    || !Array.isArray(index.sourceKeys)) throw Error("公开论文目录不可用");
  const active = new Set(index.sourceKeys.filter((key: unknown): key is string => typeof key === "string"));
  const cards = await loadCardEvidence(index.version, signal);
  return { version: index.version, cards: cards.filter(card => active.has(card.sourceKey)) };
}
export function dailyCardInput(report: Report, number: string): AddProjectEvidence {
  const prepared = prepareDaily(report);
  const matches = report.sections.flatMap((section, s) => section.blocks.flatMap((entry, b) => entry.kind === "entry" && entry.number === number ? [{ entry, s, b }] : []));
  if (matches.length !== 1) throw Error("日报条目不可用");
  const { entry, s, b } = matches[0];
  const rows = prepared.entries.get(entry)!.bodyRows.filter(row => row.parts.some(part => part.text.trim()));
  if (!rows.length) throw Error("日报正文不可用");
  const pointers = rows.map(row => `/sections/${s}/blocks/${b}/paragraphs/${row.paragraphIndex}`);
  const first = pointers[0], last = pointers.at(-1)!;
  const end = Array.from(prepared.blocks.get(last)!).length;
  const anchor = encodePublicAnchor(first, 0, end, last === first ? undefined : last);
  return { sourceKey: `daily:${report.day}@${report.sha256}`, pinnedRevision: report.sha256,
    locator: { page: null, section: anchor, locationId: null, parseVersion: null }, readDepth: "metadata", conditions: unknownPaperConditions(),
    limitations: ["日报摘录；论文阅读范围未提供。", ...(entry.structured ? [entry.structured.effect_and_boundary] : []),
      ...(entry.supplements ?? []).filter(item => item.kind === "experiment_setup").map(item => `实验条件：${item.text}`)] };
}
export async function preparePublicEvidence(target: PublicEvidenceTarget, signal: AbortSignal) {
  if (target.kind === "daily") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(target.day) || !hashPattern.test(target.version)) throw Error("日报版本不可用");
    const report = await readJson<Report>(`${target.day}/${target.version}/report.json`, signal);
    if (report.day !== target.day || report.sha256 !== target.version) throw Error("日报版本不一致");
    return { input: dailyCardInput(report, target.number), references: [] as PublicCardEvidence["references"] };
  }
  if (target.card.paperIdentity.arxivId && target.card.paperIdentity.version === null) throw Error("论文尚未固定版本，暂不能加入项目");
  const response = await fetch(`${import.meta.env.BASE_URL}card-evidence/index.json`, { signal, credentials: "omit", cache: "no-store", redirect: "error" });
  if (!response.ok) throw Error("专题来源暂不可用");
  const { version } = await response.json();
  const cards = await loadCardEvidence(version, signal);
  const matches = cards.filter(card => card.sourceKey === target.card.sourceKey);
  if (matches.length !== 1 || JSON.stringify(matches[0].paperIdentity) !== JSON.stringify(target.card.paperIdentity)
    || matches[0].title !== target.card.title || (target.card.limitations && JSON.stringify(matches[0]) !== JSON.stringify(target.card))) throw Error("公开卡片版本已变化，请重新选择后再加入");
  return { input: { sourceKey: target.card.sourceKey, pinnedRevision: version,
    locator: { page: null, section: null, locationId: null, parseVersion: null } } as AddProjectEvidence, references: matches[0].references };
}
