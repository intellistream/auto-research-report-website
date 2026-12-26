// Used before the topic index resolves. Keep the problem data and its validator
// out of the application entry, including when preloading a directory link.
export function analysisSection(query: URLSearchParams) {
  const view = query.get("view");
  const part = query.get("part");
  return view === "analysis" || view === "report" || view === "evidence"
    || (view === null && (query.has("read") || Boolean(part?.startsWith("survey-"))))
    ? "analysis" : "guide";
}

export function operatorSection(query: URLSearchParams) {
  return query.get("view") === "analysis" || query.has("problem") || query.has("card") ? "analysis" : "guide";
}

export function specDecSection(query: URLSearchParams) {
  const view = query.get("view");
  const part = query.get("part");
  // Retired report/paper URLs resolve to active sections without exposing frozen readers.
  const legacyReport = view === "report" || (!view && (query.has("read") || part?.startsWith("survey-")));
  if (view === "evidence" || legacyReport) return "evidence";
  return view === "analysis" || (!view && (query.get("problem") || query.get("card"))) ? "analysis" : "guide";
}
