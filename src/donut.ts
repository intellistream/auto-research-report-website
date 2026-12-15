/** Draw each display-only slice as a separate arc, including a complete ring. */
export function donutArc(cx: number, cy: number, radius: number, offset: number, share: number) {
  const point = (percent: number) => {
    const angle = percent * Math.PI / 50 - Math.PI / 2;
    return `${cx + radius * Math.cos(angle)} ${cy + radius * Math.sin(angle)}`;
  };
  const arc = (length: number, end: number) => `A ${radius} ${radius} 0 ${length > 50 ? 1 : 0} 1 ${point(end)}`;
  if (share >= 100) return `M ${point(offset)} ${arc(50, offset + 50)} ${arc(50, offset + 100)}`;
  return `M ${point(offset)} ${arc(share, offset + share)}`;
}

/** Use the same palette for a ring and its legend, even when empty slices drop out. */
export function donutColor(index: number, fallback: string) {
  if (import.meta.env.VITE_WORKBENCH_MODE !== "enabled" || index < 0) return fallback;
  return `var(--chart-${index + 1}, ${fallback})`;
}
