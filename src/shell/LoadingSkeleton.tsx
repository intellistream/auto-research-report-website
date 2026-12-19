import "./loading-skeleton.css";

export function SkeletonLines() {
  return <div aria-hidden="true" className="skeleton-lines"><span /><span /><span /><span /></div>;
}

type Props = { label: string; title?: string; layout?: "page" | "grid" | "form" | "section" | "inline" };

/** A shared visual placeholder. Never include its text in a selection or an archived page. */
export default function LoadingSkeleton({ label, title, layout = "section" }: Props) {
  if (layout === "inline") return (
    <span className="loading-skeleton loading-skeleton--inline" data-selection-ignore="true" role="status">
      <span className="skeleton-status">{label}</span>
      <span className="skeleton-lines" aria-hidden="true"><span /><span /></span>
    </span>
  );
  return (
    <div className={`loading-skeleton loading-skeleton--${layout}`} data-selection-ignore="true" role="status" aria-label={label} aria-busy="true">
      {title && <div className="skeleton-heading">{title}</div>}
      <SkeletonLines />
      {(layout === "page" || layout === "grid") && <SkeletonLines />}
      {layout === "grid" && <><SkeletonLines /><SkeletonLines /></>}
    </div>
  );
}
