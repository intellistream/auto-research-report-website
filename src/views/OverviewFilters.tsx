import { useEffect, useId, useRef, useState, type CSSProperties, type RefObject } from "react";
import { CalendarDays, ChevronUp, GripVertical, RotateCcw, SlidersHorizontal, X } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { constrainPosition, viewportSize, type Bounds, type Point, type Size } from "../shell/assistant-position";
import { useFloatingDrag } from "../shell/useFloatingDrag";

const sources = [
  ["", "全部来源", ""],
  ["github:vllm-project/vllm", "vLLM", "dot-vllm"],
  ["github:vllm-project/vllm-ascend", "vLLM Ascend", "dot-ascend"],
] as const;
const bounds = [
  ["from", "起始日期"],
  ["to", "截止日期"],
] as const;
type Bound = (typeof bounds)[number][0];
const viewportInset = 12;
const panelGap = 10;
const panelMaxWidth = 410;
const railWidth = 44;
const railInset = 8;

function ReportDatePicker({ days, value, label, onSelect }: {
  days: string[];
  value: string;
  label: string;
  onSelect: (day: string) => void;
}) {
  const years = [...new Set(days.map((day) => day.slice(0, 4)))];
  const initialYear = value.slice(0, 4);
  const [year, setYear] = useState(years.includes(initialYear) ? initialYear : years[0] ?? "");
  const [preferredMonth, setPreferredMonth] = useState(value.slice(5, 7));
  useEffect(() => {
    const selected = days.includes(value) ? value : days[0] ?? "";
    setYear(selected.slice(0, 4));
    setPreferredMonth(selected.slice(5, 7));
  }, [value, days]);
  const yearDays = days.filter((day) => day.startsWith(year));
  const months = [...new Set(yearDays.map((day) => day.slice(5, 7)))];
  const month = months.includes(preferredMonth) ? preferredMonth : months[0] ?? "";
  const monthDays = yearDays.filter((day) => day.slice(5, 7) === month).reverse();

  return (
    <div className="overview-date-picker" role="group" aria-label={label}>
      <div className="overview-date-month">
        <label>
          年
          <select value={year} onChange={(event) => setYear(event.target.value)}>
            {years.map((item) => <option key={item} value={item}>{item} 年</option>)}
          </select>
        </label>
        <label>
          月
          <select value={month} onChange={(event) => setPreferredMonth(event.target.value)}>
            {months.map((item) => <option key={item} value={item}>{Number(item)} 月</option>)}
          </select>
        </label>
        <button type="button" className="preset-chip" aria-pressed={!value} onClick={() => onSelect("")}>
          不限
        </button>
      </div>
      <div className="overview-date-days" role="group" aria-label="选择日报日期">
        {monthDays.map((day) => (
          <button
            key={day} type="button" className="preset-chip"
            aria-label={day} aria-pressed={value === day} onClick={() => onSelect(day)}
          >
            {Number(day.slice(8))} 日
          </button>
        ))}
      </div>
    </div>
  );
}

export default function OverviewFilters({ contentRef, days, reportCount, prCount }: {
  contentRef: RefObject<HTMLDivElement | null>;
  days: string[];
  reportCount: number;
  prCount?: number;
}) {
  const [query, setQuery] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Bound | null>(null);
  const [position, setPosition] = useState<Point | null>(null);
  const [geometry, setGeometry] = useState<{ button: Bounds; viewport: Size; gutter: number }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const id = useId();
  const source = query.get("source") ?? "";
  const from = query.get("from") ?? "";
  const to = query.get("to") ?? "";
  const sourceLabel = sources.find(([key]) => key === source)?.[1] ?? "全部来源";
  const dateLabel = from || to ? `${from || "不限"} 至 ${to || "不限"}` : "全部期次";

  const drag = useFloatingDrag(trigger, (start, delta) => {
    setPosition(constrainPosition(
      { x: start.x + delta.x, y: start.y + delta.y }, start, viewportSize(),
    ));
  });

  const gutter = geometry?.gutter ?? 0;
  const rail = gutter >= railWidth + 2 * railInset;

  useEffect(() => {
    const button = trigger.current;
    const content = contentRef.current;
    if (!button || !content) return;

    const measure = () => {
      const { x, y, width, height } = button.getBoundingClientRect();
      const viewport = viewportSize();
      setGeometry({
        button: { x, y, width, height },
        viewport,
        gutter: content.getBoundingClientRect().left,
      });
      setPosition((current) => current && constrainPosition(current, { width, height }, viewport));
    };

    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(button);
    observer?.observe(content);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [contentRef, rail, open]);

  function close(returnFocus = true) {
    setOpen(false);
    if (returnFocus) trigger.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  const dockLeft = rail && !position ? Math.round((gutter - railWidth) / 2) : undefined;
  const docked = dockLeft !== undefined;
  const anchor = position && geometry && constrainPosition(position, geometry.button, geometry.viewport);
  const triggerStyle: CSSProperties = {
    width: rail ? railWidth : undefined,
    left: anchor?.x ?? dockLeft,
    top: anchor?.y,
    bottom: anchor ? "auto" : undefined,
  };

  const buttonBounds = anchor && geometry ? { ...geometry.button, ...anchor } : geometry?.button;
  const above = buttonBounds ? buttonBounds.y - panelGap - viewportInset : 0;
  const below = buttonBounds && geometry
    ? geometry.viewport.height - buttonBounds.y - buttonBounds.height - panelGap - viewportInset : 0;
  const opensBelow = below > above;
  let panelStyle: CSSProperties | undefined;
  if (buttonBounds && geometry) {
    const width = Math.max(0, Math.min(panelMaxWidth, geometry.viewport.width - 2 * viewportInset));
    const available = Math.max(0, geometry.viewport.height - 2 * viewportInset);
    const room = Math.max(above, below);
    // On a short viewport use its full height rather than a tiny anchored panel.
    const fullHeight = docked || room < Math.min(320, available);
    const dockedTop = Math.min(78, Math.max(viewportInset, geometry.viewport.height - 320));
    panelStyle = {
      width,
      left: Math.max(viewportInset, Math.min(docked ? dockLeft + railWidth + panelGap : buttonBounds.x,
        geometry.viewport.width - width - viewportInset)),
      top: docked ? dockedTop : fullHeight ? viewportInset : opensBelow ? buttonBounds.y + buttonBounds.height + panelGap : "auto",
      bottom: fullHeight || opensBelow ? "auto" : geometry.viewport.height - buttonBounds.y + panelGap,
      maxHeight: docked ? Math.max(0, geometry.viewport.height - dockedTop - viewportInset) : fullHeight ? available : room,
    };
  }

  function updateScope(values: Partial<Record<"source" | Bound, string>>) {
    const next = new URLSearchParams(query);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setQuery(next, { replace: true });
  }

  function selectDate(bound: Bound, value: string) {
    const values: Partial<Record<Bound, string>> = { [bound]: value };
    if (bound === "from" && value && to && value > to) values.to = value;
    if (bound === "to" && value && from && value < from) values.from = value;
    updateScope(values);
  }

  return (
    <div className="overview-filters">
      <button
        type="button" className="overview-filter-trigger" ref={trigger}
        aria-expanded={open} aria-controls={id} aria-haspopup="dialog"
        onClick={() => open ? close() : setOpen(true)}
        aria-label="总览筛选" aria-describedby={id + "-scope"}
        title={`${sourceLabel} · ${dateLabel}\n点击筛选，拖动换位`}
        data-filtered={Boolean(source || from || to)} data-opens-below={opensBelow}
        data-rail={rail} data-docked={docked} data-inline={!rail && !anchor} style={triggerStyle}
        {...drag}
      >
        <span className="overview-filter-trigger-icon"><SlidersHorizontal size={19} aria-hidden /></span>
        <span className="overview-filter-trigger-copy">
          <strong>总览筛选</strong>
          <small id={id + "-scope"}>{sourceLabel} · {dateLabel}</small>
        </span>
        <span className="overview-filter-trigger-controls" aria-hidden="true">
          <ChevronUp size={15} className="overview-filter-chevron" />
          <GripVertical size={15} className="overview-filter-grip" />
        </span>
      </button>
      <section id={id} ref={panel} className="overview-filter-popover" role="dialog" hidden={!open}
        aria-labelledby={id + "-title"} data-docked={docked} style={panelStyle}>
        <header className="overview-filter-heading">
          <h2 id={id + "-title"}>总览筛选</h2>
          <button type="button" className="overview-filter-close" onClick={() => close()}
            aria-label="收起总览筛选"><X size={18} aria-hidden /></button>
        </header>

        <div className="overview-filter-field" role="group" aria-label="社区来源">
          <span className="filter-group-label">社区来源</span>
          <div className="segmented-pills">
            {sources.map(([value, label, dotClass]) => (
              <button type="button" key={label} className="pill-btn" aria-pressed={source === value}
                onClick={() => updateScope({ source: value })}>
                {dotClass && <i className={dotClass} aria-hidden />}
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overview-filter-field" role="group" aria-label="日报日期">
          <span className="filter-group-label">日报日期</span>
          <div className="date-presets" role="group" aria-label="快捷日期窗口">
            <button type="button" className="preset-chip" aria-pressed={!from && !to}
              onClick={() => updateScope({ from: "", to: "" })}>全部期次</button>
            {[7, 14].filter((size) => days.length >= size).map((size) => (
              <button type="button" key={size} className="preset-chip"
                aria-pressed={from === days[size - 1] && (!to || to === days[0])}
                onClick={() => updateScope({ from: days[size - 1], to: days[0] })}>
                近 {size} 期
              </button>
            ))}
          </div>
          <div className="overview-date-bounds">
            {bounds.map(([bound, label]) => (
              <button type="button" key={bound} className="overview-date-bound"
                aria-expanded={editing === bound} aria-controls={id + "-date"}
                onClick={() => setEditing(editing === bound ? null : bound)}>
                <CalendarDays size={15} aria-hidden />
                <span>{label} <strong>{(bound === "from" ? from : to) || "不限"}</strong></span>
              </button>
            ))}
          </div>
          <div id={id + "-date"} hidden={!editing}>
            {editing && days.length > 0 && (
              <ReportDatePicker
                key={editing}
                days={days}
                value={editing === "from" ? from : to}
                label={editing === "from" ? "选择起始日期" : "选择截止日期"}
                onSelect={(day) => selectDate(editing, day)}
              />
            )}
          </div>
        </div>

        <footer className="overview-filter-footer">
          <span className="overview-scope-pill" role="status">
            范围内 <strong>{reportCount}</strong> 期日报
            {prCount !== undefined && <> · <strong>{prCount}</strong> 项去重 PR</>}
          </span>
          <button type="button" className="filter-reset-btn" disabled={!source && !from && !to}
            onClick={() => updateScope({ source: "", from: "", to: "" })}>
            <RotateCcw size={13} aria-hidden /> 重置
          </button>
        </footer>
      </section>
    </div>
  );
}
