import type { Report, Entry } from "./report-preview-data";
import type { ParsedPublicRow } from "./public-content-source";

export function validateV2Entry(entry: unknown, at?: string): void;
export function validateDailyStructure(report: Report): void;
export function v2EntryRows(entry: Entry): (ParsedPublicRow & { paragraphIndex: number })[];
