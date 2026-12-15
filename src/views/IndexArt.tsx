// A small family of line illustrations for section covers.
export default function IndexArt({ kind }: { kind: "mods" | "topics" | "archive" }) {
  if (import.meta.env.VITE_WORKBENCH_MODE !== "enabled") return null;
  return <svg className="index-art" viewBox="-170 -120 340 240" aria-hidden="true" focusable="false">
    <g fill="none" stroke="currentColor" strokeWidth=".85">
      {Array.from({ length: 30 }, (_, i) => {
        const offset = i - 14.5;
        if (kind === "topics") return <ellipse key={i} rx="132" ry="57" transform={`rotate(${i * 6})`} />;
        if (kind === "archive") return <rect key={i} x="-62" y="-88" width="124" height="176" rx="7"
          transform={`translate(${offset * 5} ${offset * -2}) skewY(-13) rotate(12)`} />;
        return <path key={i} transform={`translate(0 ${offset * 4}) rotate(${offset * 1.3})`}
          d="M0 -66 130 0 0 66 -130 0Z" />;
      })}
    </g>
  </svg>;
}
