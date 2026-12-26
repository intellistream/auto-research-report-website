import type { ReactNode } from "react";
import relatedMods from "virtual:topic-related-mods/operator-optimization";
import TopicDetailLayout from "./TopicDetailLayout";
import type { Topic } from "./TopicPages";

export default function OperatorLayout({ topic, analysis = false, children }: {
  topic: Topic;
  analysis?: boolean;
  children: ReactNode;
}) {
  const path = `/topics/${topic.id}`;
  return (
    <TopicDetailLayout relatedMods={relatedMods} title={topic.title} subtitle={topic.description} sections={[
      { label: "导引", to: path, current: analysis ? undefined : "page" },
      { label: "专题剖析", to: path + "?view=analysis", current: analysis ? "page" : undefined },
    ]}>
      {children}
    </TopicDetailLayout>
  );
}
