import "./loading-skeleton.css";

// Until a route's own layout is available, keep the transition neutral.
export function RoutePending({ label }: { label: string }) {
  return <div className="route-pending" role="status" data-selection-ignore="true">
    <span aria-hidden="true" />{label}
  </div>;
}

export function SkeletonLines() {
  return <div aria-hidden="true" className="skeleton-lines"><span /><span /><span /><span /></div>;
}

type Props = { label: string; layout?: "page" | "form" | "section" | "inline" };

/** A shared visual placeholder. Never include its text in a selection or an archived page. */
export default function LoadingSkeleton({ label, layout = "section" }: Props) {
  if (layout === "inline") return (
    <span className="loading-skeleton loading-skeleton--inline" data-selection-ignore="true" role="status">
      <span className="skeleton-status">{label}</span>
      <span className="skeleton-lines" aria-hidden="true"><span /><span /></span>
    </span>
  );
  return (
    <div className={`loading-skeleton loading-skeleton--${layout}`} data-selection-ignore="true" role="status" aria-label={label} aria-busy="true">
      <SkeletonLines />
      {layout === "page" && <SkeletonLines />}
    </div>
  );
}
