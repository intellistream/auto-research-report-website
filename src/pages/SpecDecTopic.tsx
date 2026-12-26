import { useSearchParams } from "react-router-dom";
import type { Topic } from "./TopicPages";
import { specDecSection } from "./analysis-section";
import { SpecDecGuidePage } from "./SpecDecGuide";
import { SpecDecCommunityPage } from "./SpecDecCommunity";
import { SpecDecAnalysisPage } from "./SpecDecAnalysis";

export { SpecDecTopicCard } from "./TopicDirectoryCards";

export default function SpecDecTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const section = specDecSection(query);
  if (section === "analysis") return <SpecDecAnalysisPage />;
  if (section === "evidence") return <SpecDecCommunityPage topic={topic} />;
  return <SpecDecGuidePage />;
}
