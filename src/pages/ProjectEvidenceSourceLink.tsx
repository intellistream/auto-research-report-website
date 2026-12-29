import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { ProjectEvidenceItem } from "./workbench-research-contracts";
import { publicSelectionPath } from "./public-content-source";
import { loadCardEvidence } from "./public-project-evidence";
import { safeAnalysisUrl } from "./aclgraph-analysis";

export default function ProjectEvidenceSourceLink({ item, children }: { item: ProjectEvidenceItem; children: ReactNode }) {
  const [link, setLink] = useState<{ key: string; url?: string }>();
  const key = `${item.sourceKey}@${item.pinnedRevision}:${JSON.stringify(item.locator)}`;
  useEffect(() => {
    if (!item.sourceKey.startsWith("card:")) return;
    const controller = new AbortController();
    void loadCardEvidence(item.pinnedRevision, controller.signal).then(cards => {
      const matches = cards.filter(card => card.sourceKey === item.sourceKey);
      if (matches.length !== 1) throw Error("source unavailable");
      const card = matches[0], ref = card.references.find(ref => ref.refId === item.locator.locationId);
      if (item.locator.locationId && (!ref || ref.section !== item.locator.section || item.locator.parseVersion !== item.pinnedRevision)) throw Error("locator mismatch");
      const url = safeAnalysisUrl(ref?.sourceUrl ?? card.url);
      if (!controller.signal.aborted) setLink({ key, url });
    }).catch(() => { if (!controller.signal.aborted) setLink({ key }); });
    return () => controller.abort();
  }, [key]);
  if (item.sourceKey.startsWith("card:")) return link?.key === key && link.url
    ? <a href={link.url} target="_blank" rel="noreferrer">{children}</a> : <span>{children}{link?.key === key && <small> · 原文版本不可用</small>}</span>;
  if (/^(daily|topic|page):/.test(item.sourceKey) && item.locator.section) {
    try { return <Link to={publicSelectionPath({ dailyReportId: item.sourceKey, anchor: item.locator.section })}>{children}</Link>; } catch { /* Legacy pins may lack text coordinates. */ }
  }
  return <>{children}</>;
}
