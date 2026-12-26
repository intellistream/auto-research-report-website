import type { AclGraphEvidenceRef } from "./aclgraph-analysis";

export function evidence(refId: string, section: string, sourceUrl: string, summary: string, ...metrics: string[]): AclGraphEvidenceRef {
  return { refId, section, sourceUrl, quoteExcerpt: `摘要｜${summary}`, metrics };
}
