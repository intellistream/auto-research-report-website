import { AgentApiError, type AgentMessage, type NotesClientLike, type StructuredReferenceChip } from "./workbench-agent-contracts";
import type { MaterialManifestView, ManifestSelectionInput, MaterialSelection } from "./workbench-research-contracts";
import type { WorkbenchMaterialManifestApi } from "./workbench-material-manifest-api";
import type { WorkbenchProjectEvidenceApi } from "./workbench-project-evidence-api";
import type { LocalResearchDraft } from "./workbench-agent-state";

export interface DeepMaterialChoice {
  selection: ManifestSelectionInput;
  label: string;
  range: string;
  file?: StructuredReferenceChip;
  unavailable?: boolean;
  fullText?: string;
  recordExclusion?: boolean;
  editKey?: string;
}
export interface DeepMaterialsClient {
  load(projectId: string, sessionId: string | undefined, references: StructuredReferenceChip[], signal: AbortSignal): Promise<DeepMaterialChoice[]>;
  get(id: string, signal: AbortSignal): Promise<MaterialManifestView>;
}
export type DeepMaterialsState = { choices: DeepMaterialChoice[]; ready: boolean; dirty: boolean;
  projectId?: string; sessionId?: string; manifestId?: string; manifestRevision?: number; manifestDigest?: string };
export const deepMaterialKey = (item: Pick<MaterialSelection, "kind" | "evidenceId" | "pinnedRevision">) =>
  JSON.stringify([item.kind === "file" ? "evidence" : item.kind ?? "evidence", item.evidenceId, item.pinnedRevision]);
export const isDeepMaterialReference = (ref: StructuredReferenceChip) => ref.kind === "local_file" || ref.kind === "note" || !!ref.evidenceId;
const fileEditKey = (source: string, revision: string, locator: MaterialSelection["locator"]) =>
  JSON.stringify(["file", source, revision, locator.locationId, locator.page, locator.section]);
export function materialRange(locator: MaterialSelection["locator"]): string {
  if (locator.section === "note_markdown") return "笔记正文";
  if (locator.section === "message") return "作者原消息";
  return [locator.page ? `第 ${locator.page} 页` : locator.locationId ? "固定选段" : "全文", locator.locationId, locator.section].filter(Boolean).join(" · ");
}
export function manifestChoices(view: MaterialManifestView): DeepMaterialChoice[] {
  return view.manifest?.materials.map(item => ({
    label: item.kind === "author_fact" ? "作者陈述" : item.kind === "project_note" ? "项目笔记" : item.sourceKey,
    range: materialRange(item.locator),
    recordExclusion: !item.selected,
    ...(item.sourceKey.startsWith("local_file:") ? { editKey: fileEditKey(item.sourceKey, item.pinnedRevision, item.locator) } : {}),
    selection: { evidenceId: item.evidenceId, pinnedRevision: item.pinnedRevision, expectedUse: item.expectedUse,
      ...(item.kind === "author_fact" || item.kind === "project_note" ? { kind: item.kind } : {}),
      selected: item.selected, ...(item.kind === "author_fact" && item.selected ? { confirmAuthor: true } : {}) },
  })) ?? [];
}
function matches(ref: StructuredReferenceChip, item: { id: string; sourceKey: string; pinnedRevision: string; locator: MaterialSelection["locator"] }) {
  return ref.evidenceId === item.id && ref.pinnedRevision === item.pinnedRevision
    || ref.kind === "local_file" && item.sourceKey === `local_file:${ref.fileId}` && ref.parseVersion === item.pinnedRevision
      && (ref.locationId ?? null) === item.locator.locationId && (ref.locationId || (ref.page ?? null) === item.locator.page);
}

/** Only identifiers and pins leave this module; original message prose is hashed locally. */
export async function loadDeepMaterialChoices(input: {
  projectId: string; sessionId?: string; references: StructuredReferenceChip[]; messages: AgentMessage[];
  evidence: Pick<WorkbenchProjectEvidenceApi, "list">; notes: Pick<NotesClientLike, "listItems">; signal: AbortSignal;
}): Promise<DeepMaterialChoice[]> {
  const { projectId, sessionId, references, evidence, notes, signal } = input;
  const choices: DeepMaterialChoice[] = [], matched = new Set<StructuredReferenceChip>();
  const filePins = new Map<string, Set<string>>();
  let cursor: string | undefined;
  const evidenceCursors = new Set<string>();
  do {
    const page = await evidence.list(projectId, { cursor, limit: 100 }, signal);
    for (const item of page.items) {
      if (item.projectId !== projectId) throw new Error("Invalid material scope");
      if (item.kind === "local_file") {
        const versions = filePins.get(item.sourceKey) ?? new Set<string>();
        versions.add(item.pinnedRevision); filePins.set(item.sourceKey, versions);
      }
      const refs = references.filter(ref => matches(ref, item));
      refs.forEach(ref => matched.add(ref));
      choices.push({ label: item.displayName || refs[0]?.label || item.sourceKey, range: materialRange(item.locator),
        ...(item.kind === "local_file" ? { editKey: fileEditKey(item.sourceKey, item.pinnedRevision, item.locator) } : {}),
        selection: { evidenceId: item.id, pinnedRevision: item.pinnedRevision, selected: refs.length > 0,
          expectedUse: item.kind === "local_file" || item.kind === "report_excerpt" ? "private_context" : "public_lookup" } });
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && evidenceCursors.has(cursor)) throw new Error("Invalid material cursor");
    if (cursor) evidenceCursors.add(cursor);
  } while (cursor);
  const noteCursors = new Set<string>();
  do {
    const page = await notes.listItems({ projectId, cursor, limit: 100 }, signal);
    for (const note of page.items) {
      if (note.operation !== "upsert" || note.projectId !== projectId || note.visibility !== "private"
        || !["pending", "indexed"].includes(note.indexState) || !note.noteMarkdown?.trim()
        || !Number.isSafeInteger(note.version) || note.version < 1 || note.deletedAt || note.sourceDeleted || note.sourceUnavailable
        || note.sourceState && note.sourceState !== "available") continue;
      const refs = references.filter(ref => ref.kind === "note" && ref.noteId === note.noteId && ref.noteVersion === String(note.version));
      refs.forEach(ref => matched.add(ref));
      choices.push({ label: note.target.title || `项目笔记 ${note.noteId}`, range: "笔记正文",
        selection: { kind: "project_note", evidenceId: note.noteId, pinnedRevision: String(note.version), expectedUse: "private_context", selected: refs.length > 0 } });
    }
    cursor = page.nextCursor ?? undefined;
    if (page.hasMore && !cursor || cursor && noteCursors.has(cursor)) throw new Error("Invalid note cursor");
    if (cursor) noteCursors.add(cursor);
  } while (cursor);
  for (const ref of references.filter(ref => !matched.has(ref) && isDeepMaterialReference(ref))) {
    // A selected local file may not yet have a project evidence pin. Create it only
    // when the user explicitly prepares a manifest, never during this read.
    choices.push({ label: ref.label, range: ref.page ? `第 ${ref.page} 页` : ref.locationId ? "固定选段" : "全文",
      ...(ref.kind === "local_file" ? { editKey: fileEditKey(`local_file:${ref.fileId}`, ref.parseVersion!, {
        page: ref.page ?? null, locationId: ref.locationId ?? null, section: null, parseVersion: ref.parseVersion ?? null,
      }) } : {}),
      file: ref.kind === "local_file" && ref.fileId && ref.parseVersion ? ref : undefined,
      unavailable: !!ref.unavailable || !(ref.kind === "local_file" && ref.fileId && ref.parseVersion)
        || !!ref.pinnedRevision && ref.pinnedRevision !== ref.parseVersion
        || !!ref.fileId && filePins.has(`local_file:${ref.fileId}`) && !filePins.get(`local_file:${ref.fileId}`)!.has(ref.parseVersion!),
      selection: { evidenceId: ref.evidenceId || ref.id, pinnedRevision: ref.pinnedRevision || ref.parseVersion || "unavailable",
        expectedUse: "private_context", selected: true } });
  }
  for (const message of input.messages) {
    if (message.sessionId !== sessionId || message.role !== "user" || message.sourceRedacted || !message.body.trim()
      || message.messageId !== `${message.turnId}:user`) continue;
    const bytes = new TextEncoder().encode(message.body);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const revision = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
    const chars = Array.from(message.body);
    choices.push({ label: chars.slice(0, 120).join("") + (chars.length > 120 ? "…" : ""), fullText: message.body, range: `作者原消息 · ${message.createdAt}`,
      selection: { kind: "author_fact", evidenceId: message.messageId, pinnedRevision: revision, expectedUse: "private_context", selected: false } });
  }
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  return choices;
}

export async function createDeepMaterialManifest(deps: {
  evidence: Pick<WorkbenchProjectEvidenceApi, "add">; manifests: Pick<WorkbenchMaterialManifestApi, "create">;
}, sessionId: string, draft: LocalResearchDraft, choices: DeepMaterialChoice[], signal: AbortSignal) {
  if (choices.some(choice => choice.unavailable && choice.selection.selected !== false))
    throw new AgentApiError("已选资料尚未入库或版本不可用，请重新选择。", "source_unavailable", 409);
  const selections: ManifestSelectionInput[] = [];
  for (const choice of choices) {
    const item = choice.selection;
    // Unchecked candidates are not valid exclusions until the user explicitly
    // excludes a fixed source. An unpinned file has only a local exclusion.
    if (item.selected === false && (!choice.recordExclusion || choice.file)) continue;
    if (choice.unavailable) {
      // No valid source exists to bind. Keep the unavailable exclusion visible in
      // the picker and require a valid source before it can enter the manifest.
      continue;
    }
    let evidenceId = item.evidenceId;
    if (choice.file) {
      const ref = choice.file;
      const pin = await deps.evidence.add(draft.projectId, { kind: "local_file", sourceKey: `local_file:${ref.fileId}`,
        pinnedRevision: ref.parseVersion!, locator: { page: ref.page ?? null, locationId: ref.locationId ?? null,
          parseVersion: ref.parseVersion!, section: null } }, signal);
      evidenceId = pin.id;
    }
    selections.push({ evidenceId, pinnedRevision: item.pinnedRevision, expectedUse: item.expectedUse,
      ...(item.kind ? { kind: item.kind } : {}), selected: item.selected !== false,
      ...(item.kind === "author_fact" && item.selected !== false ? { confirmAuthor: true } : {}) });
  }
  return deps.manifests.create(sessionId, { projectId: draft.projectId, query: draft.query, days: draft.days, mode: "deep_research", selections }, signal);
}

export function deepMaterialError(error: unknown): string {
  const code = error instanceof AgentApiError ? error.code : "";
  if (["material_too_large", "material_budget_exceeded"].includes(code)) return "材料超限：最多 16 项，每项 12,000 字节，合计 24,000 字节。请选择更小范围后重新核对。";
  if (["missing_page", "missing_segment", "invalid_file_range", "no_readable_material"].includes(code)) return "所选范围有缺页或尚无可读正文，请重新解析或选择完整范围。";
  return "材料读取或版本核对未完成，请重新读取；不会自动启动研究。";
}
