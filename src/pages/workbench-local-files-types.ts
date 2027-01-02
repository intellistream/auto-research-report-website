import { selectionPageCount, type StructuredReferenceChip } from "./workbench-agent-contracts";

export type LocalFileUploadTarget = { sessionId: string; studyId?: never } | { studyId: string; sessionId?: never };
export type LocalFileFormat = "pdf" | "txt" | "md" | "html";
export type LocalFileContext = { sessionId: string; studyId?: never; manage?: never } | { studyId: string; sessionId?: never; manage?: never } | { manage: true; sessionId?: never; studyId?: never };
export type LocalFileBinding = { bindingId: string; scope: "session" | "study" | "global"; sessionId?: string; studyId?: string };
export type NewFileBinding = Omit<LocalFileBinding, "bindingId">;
export type LocalFileLocation = { kind: "pdf"; page: number; bbox?: [number, number, number, number]; pageWidth?: number; pageHeight?: number; rotation?: number }
  | { kind: "text"; lineStart?: number; lineEnd?: number; heading?: string; paragraph?: number; originalStart?: number; originalEnd?: number; charStart?: number; charEnd?: number };
export interface LocalFileAnchor { useSegmentBounds?: true; selection?: { start: number; end: number }; textSelection?: { start: number; end: number }; fileId: string; parseVersion: string; locationId: string; location?: LocalFileLocation; representation?: "native" | "ocr" | "visual_description"; aiReviewed?: boolean; }
export interface LocalFileIssue { code?: string; category?: string; message: string; retryable?: boolean; page?: number; bbox?: number[]; }
export interface LocalFileCoverage { totalPages: number; usablePages: number[]; missing: (number | LocalFileIssue)[]; issues: LocalFileIssue[]; }
export interface LocalFileRecord {
  fileId: string; filename: string; format: LocalFileFormat; byteLength: number; state: "processing" | "ready" | "failed" | "deleted";
  phase: "queued" | "parsing" | "complete" | "failed" | "deleted"; parseVersion: string | null; error: LocalFileIssue | null;
  bindings: LocalFileBinding[]; coverage: LocalFileCoverage; createdAt: number; updatedAt: number;
}
/** A reader projection. Coverage diagnostics and management fields have not been loaded. */
export interface LocalFileReaderMetadata {
  fileId: string; filename: string; format: LocalFileFormat; byteLength: number; parseVersion: string | null; totalPages: number;
}
export interface FileTransfer { id: string; file: File; key: string; state: "waiting" | "checking" | "uploading" | "failed" | "uploaded"; referenceSession?: string; batchId?: string; record?: LocalFileRecord; loaded: number; total: number; error?: string; target: LocalFileUploadTarget; reused?: boolean; }
export type ComposerFile = Pick<LocalFileRecord, "fileId" | "filename" | "state" | "phase" | "parseVersion" | "error"> & {
  coverage: { totalPages: number; usableCount?: number };
};

export function parseComposerFiles(value: unknown): ComposerFile[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("Invalid attachments");
  const seen = new Set<string>();
  for (const file of value) {
    if (!file || typeof file.fileId !== "string" || !file.fileId || seen.has(file.fileId)
      || typeof file.filename !== "string" || !file.filename
      || !["ready", "processing", "failed"].includes(file.state)
      || !["queued", "parsing", "complete", "failed"].includes(file.phase)
      || !(file.parseVersion === null || typeof file.parseVersion === "string" && file.parseVersion)
      || !Number.isSafeInteger(file.coverage?.totalPages) || file.coverage.totalPages < 0
      || (file.coverage.usableCount !== undefined && (!Number.isSafeInteger(file.coverage.usableCount) || file.coverage.usableCount < 0))
      || (file.error != null && typeof file.error.message !== "string")) throw new Error("Invalid attachment");
    seen.add(file.fileId);
  }
  return value;
}

export interface LocalFileLimits { singleFileBytes: Record<LocalFileFormat, number>; accountBytes: number; accountFiles: number; }
export interface LocalFileQuota { limits: LocalFileLimits; usage: { bytes: number; files: number }; remaining: { bytes: number; files: number }; }
// PaperGuard originals have no reader, attachment or editable binding projection.
export interface ManuscriptSummary {
  fileId: string; filename: string; format: "tex" | "docx"; byteLength: number; studyIds: string[];
}
export type LocalFileListItem = LocalFileRecord | ManuscriptSummary;
export function isManuscript(file: LocalFileListItem): file is ManuscriptSummary {
  return file.format === "tex" || file.format === "docx";
}
export interface LocalFileList { files: LocalFileListItem[]; total: number; limit: number; offset: number; }
export interface LocalFileSegment extends LocalFileAnchor { text: string; title?: string; nodeId?: string; }
export interface LocalFileContent { fileId: string; parseVersion: string; segments: LocalFileSegment[]; page?: number; coverage?: LocalFileCoverage; total: number; limit?: number; offset?: number; }
export interface LocalFileNoteTarget {
  fileId: string; parseVersion: string; locationId: string; sessionId?: string; selection?: { start: number; end: number }; textSelection?: { start: number; end: number }; title?: string;
  reportId?: never; reportVersion?: never; sectionId?: never; dailyReportId?: never; anchor?: never; url?: never; canonicalArxivId?: never; selectors?: never;
}
export function filePositionLabel(location?: LocalFileLocation): string {
  if (!location) return "原文片段";
  return location.kind === "pdf" ? `第 ${location.page} 页${location.bbox ? " · 原文区域" : ""}`
    : [location.heading, location.lineStart ? `第 ${location.lineStart}${location.lineEnd && location.lineEnd !== location.lineStart ? `–${location.lineEnd}` : ""} 行` : location.paragraph ? `第 ${location.paragraph} 段` : "原文片段"].filter(Boolean).join(" · ");
}
export function fileBytes(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MiB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`;
}

export function fileBoundTo(bindings: LocalFileBinding[], sessionId?: string | null, studyId?: string | null) {
  return bindings.some(binding => binding.scope === "global"
    || binding.scope === "session" && !!sessionId && binding.sessionId === sessionId
    || binding.scope === "study" && !!studyId && binding.studyId === studyId);
}
export function fileHasPublishedContent(file: ComposerFile): boolean { return !!file.parseVersion && (file.state === "ready" || file.state === "processing"); }

export function fileReference(file: ComposerFile): StructuredReferenceChip { return { id: `local:${file.fileId}`, kind: "local_file", label: file.filename, fileId: file.fileId, [selectionPageCount]: file.coverage?.totalPages, ...(file.parseVersion ? { parseVersion: file.parseVersion } : {}) }; }
