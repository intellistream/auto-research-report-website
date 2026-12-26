import { useParams } from "react-router-dom";
import snapshot from "virtual:topic-directory-index";
import TopicPages from "./BrowserTopicPages";
import type { DirectoryIndex } from "./topic-directory-model";
import "./topics.css";

// Dedicated guides use only directory fields. Evidence lists and pinned
// versions continue to use the selected snapshot's full record.
export default function TopicLanding({ directory = snapshot }: { directory?: DirectoryIndex }) {
  const { topicId } = useParams();
  const card = directory?.topics.find(item => item.id === topicId);
  const index = directory && { schemaVersion: directory.schemaVersion, topics: card ? [{ ...card, entries: [] }] : [] };
  return <TopicPages index={index} />;
}
