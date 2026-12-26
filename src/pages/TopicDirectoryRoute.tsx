import TopicDirectory from "./TopicDirectory";
import type { TopicIndex } from "./TopicPages";
import type { DirectoryIndex } from "./topic-directory-model";
import snapshot from "virtual:topic-directory-index";

// The snapshot and canonical detail assets ship in the same versioned build.
// Development and local report previews retain their live index.
export default function TopicDirectoryRoute({ index, error }: { index?: TopicIndex | DirectoryIndex; error?: string }) {
  return <TopicDirectory index={index ?? snapshot} error={error} />;
}
