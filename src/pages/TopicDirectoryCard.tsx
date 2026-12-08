import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

type Props = {
  title: string;
  description: string;
  path?: string;
  status?: string;
  summary?: ReactNode;
  detail?: ReactNode;
  repositories?: Readonly<Record<string, number>>;
  repositorySegments?: readonly { label: string; count: number; className: string }[];
  sections?: readonly { label: string; search?: string }[];
};

export default function TopicDirectoryCard({
  title, description, path, status = "技术专题", summary, detail, repositories, repositorySegments, sections,
}: Props) {
  const vllmCount = repositories?.vllm ?? 0;
  const ascendCount = repositories?.["vllm-ascend"] ?? 0;
  const otherRepositories = Object.entries(repositories ?? {}).filter(([repository, count]) => !["vllm", "vllm-ascend"].includes(repository) && count > 0);
  const segments = repositorySegments ?? (repositories && [
    { label: "vLLM", count: vllmCount, className: "topic-directory-vllm" },
    { label: "vLLM Ascend", count: ascendCount, className: "topic-directory-ascend" },
    ...otherRepositories.map(([label, count]) => ({ label, count, className: "topic-directory-other" })),
  ]);
  return (
    <li className="topic-directory-card">
      <div className="topic-directory-card-top">
        <span className="survey-status">{status}</span>
        {summary && <span className="topic-meta">{summary}</span>}
      </div>
      <h2>
        {path ? <Link to={path}>{title} <ArrowUpRight size={16} aria-hidden="true" /></Link> : title}
      </h2>
      <div className="topic-directory-content">
        <p className="topic-directory-description">{description}</p>
        {detail && <p className="topic-directory-detail">{detail}</p>}
      </div>
      {segments && (
        <div className="topic-directory-evidence">
          <div className="topic-directory-ratio" aria-hidden="true">
            {segments.filter(segment => segment.count > 0).map(segment =>
              <span key={segment.label} className={segment.className} style={{ flex: segment.count }} />)}
          </div>
          <div className="topic-directory-counts">
            {segments.map(segment => <span key={segment.label}><i className={segment.className} /> {segment.label} <strong>{segment.count}</strong></span>)}
          </div>
        </div>
      )}
      {path && sections?.length ? (
        <div className="topic-section-links">
          {sections.map(({ label, search }) => (
            <Link key={search ?? ""} to={{ pathname: path, search }}>{label}</Link>
          ))}
        </div>
      ) : null}
    </li>
  );
}
