import { useSearchParams } from "react-router-dom";
import { operatorSection } from "./analysis-section";
import OperatorAnalysis from "./OperatorAnalysis";
import OperatorGuide from "./OperatorGuide";
import type { Topic } from "./TopicPages";

export default function OperatorOptimizationTopic({ topic }: { topic: Topic }) {
  const [query] = useSearchParams();
  const Page = operatorSection(query) === "analysis" ? OperatorAnalysis : OperatorGuide;
  return <Page topic={topic} />;
}
