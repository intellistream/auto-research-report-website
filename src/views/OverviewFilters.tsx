import { useEffect, useId, useState } from "react";
import { sources as labels } from "../navigation-terms";
import { CalendarDays, RotateCcw } from "lucide-react";
import { useSearchParams } from "react-router-dom";

const sources = [
  ["", "全部来源", "dot-total"],
  [labels.vllm.workId, labels.vllm.name, labels.vllm.dot],
  [labels.ascend.workId, labels.ascend.name, labels.ascend.dot],
] as const;
const bounds = [
  ["from", "起始日期"],
  ["to", "截止日期"],
] as const;
type Bound = (typeof bounds)[number][0];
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

export default function OverviewFilters({ days, waiting = false }: { days: string[]; waiting?: boolean }) {
  const [query, setQuery] = useSearchParams();
  const [custom, setCustom] = useState(false);
  const [editing, setEditing] = useState<Bound | null>(null);
  const id = useId();
  const source = query.get("source") ?? "";
  const from = query.get("from") ?? "";
  const to = query.get("to") ?? "";
  const presets = [7, 14].filter((size) => waiting || days.length >= size);
  const preset = presets.find((size) => from === days[size - 1] && (!to || to === days[0]));
  const expanded = !waiting && (custom || Boolean((from || to) && !preset));

  function updateScope(values: Partial<Record<"source" | Bound, string>>) {
    const next = new URLSearchParams(query);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    const day = next.get("chartDay");
    if (day && (day < (next.get("from") || "") || day > (next.get("to") || day))) {
      next.delete("chartDay");
      if (next.has("chartStage") && !next.has("stage")) next.set("stage", next.get("chartStage")!);
      next.delete("chartStage");
    }
    setQuery(next, { replace: true, preventScrollReset: true });
  }

  function selectDate(bound: Bound, value: string) {
    const values: Partial<Record<Bound, string>> = { [bound]: value };
    if (bound === "from" && value && to && value > to) values.to = value;
    if (bound === "to" && value && from && value < from) values.from = value;
    setCustom(true);
    updateScope(values);
    setEditing(null);
  }

  function applyPreset(size?: number, reset = false) {
    setCustom(false);
    setEditing(null);
    updateScope({ from: size ? days[size - 1] : "", to: size ? days[0] : "", ...(reset ? { source: "" } : {}) });
  }

  return (
    <div className="overview-filters" role="group" aria-label="总览筛选">
      <div className="panorama-filter-line">
        <div className="segmented-pills" role="group" aria-label="社区来源">
          {sources.map(([value, label, dotClass]) => (
            <button type="button" key={label} className="pill-btn" aria-pressed={source === value}
              onClick={() => updateScope({ source: value })}>
              <i className={dotClass} aria-hidden />{label}
            </button>
          ))}
        </div>
        <div className="segmented-pills" role="group" aria-label="快捷日期窗口">
          {presets.map(size => (
            <button type="button" key={size} className="pill-btn" disabled={waiting} aria-pressed={!expanded && preset === size}
              onClick={() => applyPreset(size)}>近 {size} 期</button>
          ))}
          <button type="button" className="pill-btn" aria-pressed={!expanded && !from && !to}
            onClick={() => applyPreset()}>全部期次</button>
          <button type="button" className="pill-btn" disabled={waiting} aria-pressed={expanded} aria-expanded={expanded}
            aria-controls={id} onClick={() => expanded ? applyPreset() : setCustom(true)}>自定义</button>
        </div>
        <button type="button" className="filter-reset-btn" disabled={!source && !from && !to && !expanded}
          onClick={() => applyPreset(undefined, true)}><RotateCcw size={14} aria-hidden />重置</button>
      </div>
      <div id={id} className="panorama-calendar" hidden={!expanded} onKeyDown={e => {
        if (e.key === "Escape") setEditing(null);
      }}>
          <div className="overview-date-bounds">
            {bounds.map(([bound, label]) => (
              <button type="button" key={bound} className="overview-date-bound"
                aria-expanded={editing === bound} aria-controls={id + "-date"}
                onClick={() => { setCustom(true); setEditing(editing === bound ? null : bound); }}>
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
    </div>
  );
}
