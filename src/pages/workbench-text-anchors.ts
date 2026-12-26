import { isValidJsonPointer } from "./workbench-json-pointer";

// The browser uses UTF-16 offsets. Report, public and local-file APIs
// use Unicode code points. Keep conversion and versioned selectors here.
export function codePointLength(text: string): number {
  let length = 0;
  for (const _point of text) length++;
  return length;
}
export function utf16OffsetToCodePointOffset(text: string, utf16Offset: number): number {
  if (typeof text !== "string" || !Number.isInteger(utf16Offset) || utf16Offset < 0 || utf16Offset > text.length) throw new RangeError("Invalid UTF-16 offset");
  if (utf16Offset > 0 && utf16Offset < text.length) {
    const previous = text.charCodeAt(utf16Offset - 1);
    const current = text.charCodeAt(utf16Offset);
    if (previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff) throw new RangeError("Offset splits a surrogate pair");
  }
  return codePointLength(text.slice(0, utf16Offset));
}
export function codePointOffsetToUtf16Offset(text: string, codePointOffset: number): number {
  if (!Number.isInteger(codePointOffset) || codePointOffset < 0) throw new RangeError("Invalid code point offset");
  let points = 0;
  let units = 0;
  for (const point of text) {
    if (points === codePointOffset) return units;
    units += point.length;
    points++;
  }
  if (points === codePointOffset) return units;
  throw new RangeError("Invalid code point offset");
}
export function sliceByCodePoints(text: string, start: number, end: number): string {
  if (end < start) throw new RangeError("Invalid code point range");
  return text.slice(codePointOffsetToUtf16Offset(text, start), codePointOffsetToUtf16Offset(text, end));
}

export interface TextQuoteSelector {
  type: "TextQuoteSelector";
  exact: string;
  prefix?: string;
  suffix?: string;
}
export interface TextPositionSelector {
  type: "TextPositionSelector";
  start: number;
  end: number;
}
export type HighlightSelector = TextQuoteSelector | TextPositionSelector;
export type HighlightColor = "yellow" | "green" | "blue" | "pink" | "purple" | "none";

/** The server counts Unicode code points, and rejects unpaired surrogates. */
function selectorString(value: unknown, minimum: number, maximum: number): asserts value is string {
  if (typeof value !== "string") throw new TypeError("Invalid selector text");
  let count = 0;
  for (const point of value) {
    const code = point.charCodeAt(0);
    if (point.length === 1 && code >= 0xd800 && code <= 0xdfff) throw new TypeError("Invalid Unicode in selector");
    if (++count > maximum) throw new RangeError("Selector text exceeds its limit");
  }
  if (count < minimum) throw new RangeError("Selector text is empty");
}
export function normalizeSelectors(selectors: readonly HighlightSelector[]): HighlightSelector[] {
  if (!Array.isArray(selectors) || selectors.length < 1 || selectors.length > 2) throw new TypeError("Expected one or two selectors");
  let quote: TextQuoteSelector | undefined;
  let position: TextPositionSelector | undefined;
  for (const selector of selectors) {
    if (!selector || typeof selector !== "object" || Array.isArray(selector)) throw new TypeError("Invalid selector");
    if (selector.type === "TextQuoteSelector") {
      if (quote) throw new TypeError("Duplicate selector type");
      if (Object.keys(selector).some((key) => !["type", "exact", "prefix", "suffix"].includes(key))) throw new TypeError("Unknown quote selector field");
      selectorString(selector.exact, 1, 20000);
      if (Object.hasOwn(selector, "prefix")) selectorString(selector.prefix, 0, 512);
      if (Object.hasOwn(selector, "suffix")) selectorString(selector.suffix, 0, 512);
      quote = { type: "TextQuoteSelector", exact: selector.exact, ...(selector.prefix !== undefined ? { prefix: selector.prefix } : {}), ...(selector.suffix !== undefined ? { suffix: selector.suffix } : {}) };
    } else if (selector.type === "TextPositionSelector") {
      if (position) throw new TypeError("Duplicate selector type");
      if (Object.keys(selector).some((key) => !["type", "start", "end"].includes(key))) throw new TypeError("Unknown position selector field");
      if (!Number.isSafeInteger(selector.start) || !Number.isSafeInteger(selector.end) || selector.start < 0 || selector.end <= selector.start) throw new RangeError("Invalid selector position");
      position = { type: "TextPositionSelector", start: selector.start, end: selector.end };
    } else throw new TypeError("Unknown selector type");
  }
  return [...(quote ? [quote] : []), ...(position ? [position] : [])];
}
export function buildSelectionSelectors(blockText: string, startUtf16: number, endUtf16: number, contextCodePoints = 32): [TextQuoteSelector, TextPositionSelector] {
  const start = utf16OffsetToCodePointOffset(blockText, startUtf16);
  const end = utf16OffsetToCodePointOffset(blockText, endUtf16);
  if (!Number.isSafeInteger(contextCodePoints) || contextCodePoints < 0) throw new RangeError("Invalid context length");
  const context = Math.min(contextCodePoints, 512);
  const quote: TextQuoteSelector = {
    type: "TextQuoteSelector", exact: blockText.slice(startUtf16, endUtf16),
    prefix: sliceByCodePoints(blockText, Math.max(0, start - context), start),
    suffix: sliceByCodePoints(blockText, end, Math.min(codePointLength(blockText), end + context)),
  };
  return normalizeSelectors([quote, { type: "TextPositionSelector", start, end }]) as [TextQuoteSelector, TextPositionSelector];
}

export const ANCHOR_PREFIX = "wb-sel:v1?";
export const MAX_ANCHOR_LENGTH = 1000;
export interface DecodedReportSelectionAnchor {
  blockPointer: string;
  position?: TextPositionSelector;
  prefix?: string;
  suffix?: string;
}
export function encodeReportSelectionAnchor(blockPointer: string, selectors: readonly HighlightSelector[]): string {
  if (!isValidJsonPointer(blockPointer)) throw new TypeError("Invalid block JSON Pointer");
  const normalized = normalizeSelectors(selectors);
  const position = normalized.find((selector): selector is TextPositionSelector => selector.type === "TextPositionSelector");
  if (!position) throw new TypeError("A report selection anchor requires a position");
  const pointerPart = `${ANCHOR_PREFIX}ptr=${encodeURIComponent(blockPointer)}`;
  const base = `${pointerPart}&s=${position.start}&e=${position.end}`;
  // Persist positions only. Quote context is report content and must not survive
  // the report's retention window inside user-authored note metadata.
  if (base.length <= MAX_ANCHOR_LENGTH) return base;
  // An oversized pointer cannot round-trip within the backend limit. Keep a
  // safely encoded prefix WITHOUT offsets so decoding fails closed. Truncating
  // a numeric end offset or returning a different valid pointer could misattach.
  let encodedPointer = "";
  for (const point of blockPointer) {
    const encoded = encodeURIComponent(point);
    if (ANCHOR_PREFIX.length + 4 + encodedPointer.length + encoded.length > MAX_ANCHOR_LENGTH) break;
    encodedPointer += encoded;
  }
  return `${ANCHOR_PREFIX}ptr=${encodedPointer}`;
}
export function decodeReportSelectionAnchor(anchor: string): DecodedReportSelectionAnchor | null {
  if (typeof anchor !== "string" || !anchor || codePointLength(anchor) > MAX_ANCHOR_LENGTH) return null;
  try {
    selectorString(anchor, 1, MAX_ANCHOR_LENGTH);
    if (!anchor.startsWith("wb-sel:")) return { blockPointer: anchor };
    if (!anchor.startsWith(ANCHOR_PREFIX)) return null;
    const params = new Map<string, string>();
    for (const part of anchor.slice(ANCHOR_PREFIX.length).split("&")) {
      const separator = part.indexOf("=");
      if (separator < 0) return null;
      const key = part.slice(0, separator);
      if (!["ptr", "s", "e", "pre", "suf"].includes(key) || params.has(key)) return null;
      params.set(key, decodeURIComponent(part.slice(separator + 1)));
    }
    const blockPointer = params.get("ptr");
    const start = params.get("s");
    const end = params.get("e");
    if (blockPointer === undefined || !isValidJsonPointer(blockPointer) || start === undefined || end === undefined || !/^(0|[1-9]\d*)$/.test(start) || !/^(0|[1-9]\d*)$/.test(end)) return null;
    const position: TextPositionSelector = { type: "TextPositionSelector", start: Number(start), end: Number(end) };
    normalizeSelectors([position]);
    const prefix = params.get("pre");
    const suffix = params.get("suf");
    if (prefix !== undefined) selectorString(prefix, 0, 512);
    if (suffix !== undefined) selectorString(suffix, 0, 512);
    return { blockPointer, position, ...(prefix !== undefined ? { prefix } : {}), ...(suffix !== undefined ? { suffix } : {}) };
  } catch { return null; }
}
