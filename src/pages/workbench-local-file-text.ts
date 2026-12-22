import { codePointOffsetToUtf16Offset, utf16OffsetToCodePointOffset } from "./WorkbenchReportSelection";
import type { LocalFileSegment } from "./workbench-local-files-types";

export async function originalText(blob: Blob): Promise<string> {
  const buffer = typeof blob.arrayBuffer === "function" ? await blob.arrayBuffer() : await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.onerror = () => reject(reader.error); reader.readAsArrayBuffer(blob);
  });
  const bytes = new Uint8Array(buffer);
  const encoding = bytes[0] === 255 && bytes[1] === 254 ? "utf-16le" : bytes[0] === 254 && bytes[1] === 255 ? "utf-16be" : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
}

/** Only publications made before absolute TXT positions need a line hint. */
export function textSegmentRange(text: string, segment: LocalFileSegment) {
  const loc = segment.location;
  if (loc?.kind !== "text" || segment.representation === "visual_description") return;
  if (loc.originalStart !== undefined && loc.originalEnd !== undefined)
    return { start: loc.originalStart, end: loc.originalEnd };
  let hint = 0;
  for (let line = 1; line < (loc.lineStart ?? 1); line++) {
    const newline = text.indexOf("\n", hint);
    if (newline < 0) return;
    hint = newline + 1;
  }
  const start = text.indexOf(segment.text, hint);
  if (start < 0) return;
  return { start: utf16OffsetToCodePointOffset(text, start), end: utf16OffsetToCodePointOffset(text, start + segment.text.length) };
}

export function highlightOffsets(text: string, range?: { start: number; end: number }) {
  if (!range || range.end <= range.start) return;
  try {
    return { start: codePointOffsetToUtf16Offset(text, range.start), end: codePointOffsetToUtf16Offset(text, range.end) };
  } catch {
    return;
  }
}
