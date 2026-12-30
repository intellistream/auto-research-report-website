import { AgentHttpClient, agentObject, agentPathId } from "./workbench-agent-http";
import { selectionPageCount, AgentApiError, type StructuredReferenceChip } from "./workbench-agent-contracts";
import type { ComposerFile } from "./workbench-local-files-types";
import { sameRefs } from "./workbench-skill-judgments";
import type { JudgmentRef, MaterialManifestView, ProjectEvidenceItem } from "./workbench-research-contracts";
import { researchValidator } from "./workbench-research-validator";

export type PreviewFile = {
  fileId: string; filename: string; totalPages: number; textPages: number; parseVersion: string;
  locationId: string | null; selectedRanges: [number, number][]; estimatedPages: number[];
  visualPendingPages: number[]; unreadablePages: number[];
};
export type LibraryPreview = {
  budget?: import("./workbench-skill-charges").ModelBudget;
  view: MaterialManifestView; files: PreviewFile[]; manifestId: string; revision: number;
  workflowVersion?: "research-v2"; scopeDigest: string; estimatedMaxCalls: number; expiresAt: number;
};

// Keep only display metadata, never a second copy of the draft or excerpts.
export type ScopeLine = { label: string; revision: string; total?: number; range: string; location?: string | null };

export function selectionScope(refs: StructuredReferenceChip[], excluded: string[], pins: ProjectEvidenceItem[], catalog: ComposerFile[]): ScopeLine[] {
  const items = refs.filter(r => r.kind === "local_file" && r.fileId && !excluded.includes(r.fileId)).map(r => ({
    label: r.label, revision: r.parseVersion, fileId: r.fileId, page: r.page, location: r.locationId, count: r[selectionPageCount],
  }));
  for (const pin of pins) items.push({
    label: pin.sourceKey, revision: pin.pinnedRevision, fileId: pin.kind === "local_file" ? pin.sourceKey.slice(11) : undefined,
    page: pin.locator.page ?? undefined, location: pin.locator.locationId ?? pin.locator.section ?? undefined, count: undefined,
  });
  return items.map(({ label, revision, fileId, page, location, count }) => {
    const total = count ?? catalog.find(file => file.fileId === fileId && file.parseVersion === revision)?.coverage?.totalPages;
    const range = page ? `第 ${page} 页` : location ? "指定段落" : total ? `第 1–${total} 页` : fileId ? "整篇" : "来源信息";
    return { label, revision: revision ?? "未知", total, range, location };
  });
}

export function previewScope(preview: LibraryPreview): ScopeLine[] {
  return preview.view.manifest!.materials.map(item => {
    const { page, locationId, section } = item.locator;
    const file = preview.files.find(f => item.sourceKey === `local_file:${f.fileId}` && f.locationId === locationId
      && f.parseVersion === item.pinnedRevision);
    const ranges = file?.selectedRanges.map(([a, b]) => a === b ? `第 ${a} 页` : `第 ${a}–${b} 页`).join("、");
    return { label: file?.filename ?? item.sourceKey, revision: item.pinnedRevision, total: file?.totalPages,
      range: ranges || (page ? `第 ${page} 页` : locationId ? "指定段落" : file ? "整篇" : "来源信息"), location: locationId ?? section };
  });
}

export function selectedFiles(references: StructuredReferenceChip[], excluded: string[]) {
  return references.filter(ref => ref.kind === "local_file" && ref.fileId && !excluded.includes(ref.fileId)).map(ref => {
    if (!ref.parseVersion || (ref.page && !ref.locationId))
      throw new AgentApiError("请重新选择已解析文件或具体段落。", "version_conflict", 409);
    return { fileId: ref.fileId!, parseVersion: ref.parseVersion, pages: [], locationId: ref.locationId };
  });
}

export function accessLoss(error: unknown) {
  if (!(error instanceof AgentApiError)) return;
  if (error.authLost || error.status === 401) return "authorization_expired";
  if ([error.code, error.details?.reason].some(code =>
    code === "source_revoked" || code === "manifest_revoked" || code === "access_lost")) return "source_revoked";
}

const validRef = researchValidator<JudgmentRef>("JudgmentRef");
const validate = researchValidator<MaterialManifestView>("MaterialManifestView");
const pages = (value: unknown) => Array.isArray(value) && value.every(n => Number.isSafeInteger(n) && n > 0);
function validFile(file: unknown): file is PreviewFile {
  return agentObject(file) && typeof file.filename === "string" && typeof file.fileId === "string"
    && typeof file.parseVersion === "string" && (file.locationId == null || typeof file.locationId === "string")
    && Number.isSafeInteger(file.totalPages) && Number.isSafeInteger(file.textPages)
    && pages(file.visualPendingPages) && pages(file.unreadablePages) && pages(file.estimatedPages)
    && Array.isArray(file.selectedRanges) && file.selectedRanges.every(r => pages(r) && r.length === 2);
}

export class LibraryPreviewApi extends AgentHttpClient {
  preview(sessionId: string, body: { projectId: string; query: string; files: ReturnType<typeof selectedFiles>;
    evidenceIds: string[]; judgmentRefs?: JudgmentRef[]; requestKey: string }, signal: AbortSignal): Promise<LibraryPreview> {
    if (body.judgmentRefs && (!body.judgmentRefs.every(validRef) || !sameRefs(body.judgmentRefs, body.judgmentRefs)))
      throw new AgentApiError("Invalid judgments", "invalid_judgment_selection", 422, { dispatched: false });
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/research-materials/preview`, {
      method: "POST", body, signal, parse: value => {
        if (!agentObject(value) || (value.workflowVersion !== undefined && value.workflowVersion !== "research-v2") || !validate(value.view) || !Array.isArray(value.files) || !value.files.every(validFile)
          || !Number.isFinite(value.expiresAt) || !Number.isSafeInteger(value.estimatedMaxCalls)) throw new Error("Invalid preview");
        const { view } = value, manifest = view.manifest;
        if (!manifest || manifest.sessionId !== sessionId || manifest.projectId !== body.projectId || manifest.query !== body.query
          || view.sessionId !== sessionId || view.projectId !== body.projectId || manifest.mode !== "local_skill"
          || !sameRefs(manifest.judgmentRefs, body.judgmentRefs)
          || manifest.id !== view.id || view.id !== value.manifestId || manifest.digest !== value.scopeDigest
          || view.revision !== value.revision || manifest.revision !== view.revision
          || manifest.materials.length !== body.files.length + body.evidenceIds.length
          || manifest.materials.filter(m => m.sourceKey.startsWith("local_file:")).length !== value.files.length
          || body.evidenceIds.some(id => !manifest.materials.some(m => m.evidenceId === id))
          || body.files.some(f => !manifest.materials.some(m => m.sourceKey === `local_file:${f.fileId}`
            && m.pinnedRevision === f.parseVersion && (m.locator.locationId ?? undefined) === f.locationId
            && (!!f.locationId || m.locator.page === null)))
          || manifest.materials.some(m => !body.evidenceIds.includes(m.evidenceId) && !body.files.some(f =>
            m.sourceKey === `local_file:${f.fileId}` && m.pinnedRevision === f.parseVersion && (m.locator.locationId ?? undefined) === f.locationId))
          || value.files.some(f => !manifest.materials.some(m => m.sourceKey === `local_file:${f.fileId}`
            && m.pinnedRevision === f.parseVersion && m.locator.locationId === f.locationId))) throw new Error("Invalid preview scope");
        return value as unknown as LibraryPreview;
      },
    });
  }
}

export const historyReuseNotice = "自动核对项目内已核历史事实，仍按当前授权读取原文。";

// Old receipt strings may predate the visual coverage gate.
export function coverageReason(reason: string, pending: readonly number[] = []): string {
  return pending.length || /视觉待核页\s*[:：]?\s*\d/.test(reason)
    ? reason.replaceAll("全文已读", "仅核对文字层") : reason;
}
