// Used before the topic index resolves. Keep the problem data and its validator
// out of the application entry, including when preloading a directory link.
export function analysisSection(query: URLSearchParams) {
  const view = query.get("view");
  const part = query.get("part");
  return view === "analysis" || view === "report" || view === "evidence"
    || (view === null && (query.has("read") || Boolean(part?.startsWith("survey-"))))
    ? "analysis" : "guide";
}
