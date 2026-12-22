import type { Report, Entry } from "./report-preview-data";
import type { DailyRow } from "./daily-report-projection";

export function validateV2Entry(entry: unknown, at?: string): void;
export function validateDailyStructure(report: Report): void;
export function structuredRows(report: Report): Map<Entry, DailyRow[]>;
