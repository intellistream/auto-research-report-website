import { navigationTerm } from "../navigation-terms";
import { ArrowRight } from "lucide-react";
import { useCallback, type ReactNode } from "react";
import { preloadTopicReader } from "./BrowserTopicPages";
import { prefetchTopicIndex } from "./topic-index";
import { Link } from "react-router-dom";
import { useReaderIntent } from "./useReaderIntent";

type Props = {
  title: string;
  description: string;
  path?: string;
  status?: string;
  summary?: ReactNode;
  detail?: ReactNode;
  repositories?: Readonly<Record<string, number>>;
  repositoryLabels?: Readonly<Record<string, string>>;
  sections?: readonly { label: string; search?: string }[];
};

const repositoryColors = ["topic-directory-vllm", "topic-directory-ascend", "topic-directory-paper", "topic-directory-blue"];

export default function TopicDirectoryCard({
  title, description, path, status = "技术专题", summary, detail, repositories,
  repositoryLabels = { vllm: "vLLM", "vllm-ascend": "vLLM Ascend" }, sections,
}: Props) {
  const preload = useCallback((target: HTMLElement) => {
    if (!path) return;
    preloadTopicReader(path, target.dataset.search);
    prefetchTopicIndex(path, target.dataset.search);
  }, [path]);
  const displayTitle = navigationTerm(title);
  const intent = {
    ...useReaderIntent(preload),
    state: { topicPath: path, topicTitle: displayTitle },
  };
  const breakdown = repositories && Object.entries(repositoryLabels).map(([id, label], index) => ({
    id,
    label,
    count: repositories[id] ?? 0,
    color: repositoryColors[index % repositoryColors.length],
  }));
  if (breakdown && repositories) {
    for (const [id, count] of Object.entries(repositories)) {
      if (!Object.hasOwn(repositoryLabels, id) && count > 0) {
        breakdown.push({ id, label: id, count, color: "topic-directory-other" });
      }
    }
  }
  const workbench = import.meta.env.VITE_WORKBENCH_MODE === "enabled";
  const tagline = workbench ? status.replace(/^技术专题(?: · )?/, "") : status;
  return (
    <li className="topic-directory-card">
      <div className="topic-directory-card-top">
        {tagline && <span className="survey-status">{tagline}</span>}
        {summary && <span className="topic-meta">{summary}</span>}
      </div>
      <h2>
        {path ? <Link to={path} data-directory-item={path} {...intent}>{displayTitle} <ArrowRight size={16} aria-hidden="true" /></Link> : displayTitle}
      </h2>
      <div className="topic-directory-content">
        <p className="topic-directory-description">{description}</p>
        {detail && <p className="topic-directory-detail">{detail}</p>}
      </div>
      {breakdown && (
        <div className="topic-directory-evidence">
          <div className="topic-directory-ratio" aria-hidden="true">
            {breakdown.map(({ id, count, color }) => count > 0 && <span key={id} className={color} style={{ flex: count }} />)}
          </div>
          <div className="topic-directory-counts">
            {breakdown.map(({ id, label, count, color }) => <span key={id}><i className={color} /> {label} <strong>{count}</strong></span>)}
          </div>
        </div>
      )}
      {path && sections?.length ? (
        <div className="topic-section-links">
          {sections.map(({ label, search }) => (
            <Link key={search ?? ""} data-directory-item={path + "/" + label} data-search={search} {...intent} to={{ pathname: path, search }}>{label}</Link>
          ))}
        </div>
      ) : null}
    </li>
  );
}
