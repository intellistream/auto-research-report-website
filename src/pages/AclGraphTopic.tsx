import { useSearchParams } from "react-router-dom";
import { analysisSection } from "./analysis-section";
import AclGraphGuidePage from "./AclGraphGuide";
import AclGraphAnalysisPage from "./AclGraphAnalysisPage";

export { resolveAclGraphSearch } from "./analysis-search";
export { AclGraphTopicCard } from "./TopicDirectoryCards";

// Synchronous counterpart of the two browser readers for publication and SSR.
export default function AclGraphTopic() {
  const [query] = useSearchParams();
  return analysisSection(query) === "analysis" ? <AclGraphAnalysisPage /> : <AclGraphGuidePage />;
}
