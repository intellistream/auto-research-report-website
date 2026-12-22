import { useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { ActiveFilters, SearchField } from "../../shell/Controls";

type Facet = {
  key: string;
  label: string;
  all: string;
  options: [string, string][];
  value?: string;
};

// Public snapshots use a different vocabulary and URL schema from the live atlas.
export function ModFilters({ searchKey, primary, extra, context, reset }: {
  searchKey: "search" | "q"; primary: Facet; extra: Facet[];
  context?: [string, string]; reset: URLSearchParams;
}) {
  const [query, setQuery] = useSearchParams();
  const search = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const id = useId();
  const current = (field: Facet) => field.value ?? query.get(field.key) ?? "";
  const items: [string, string][] = [];
  if (context) items.push(context);
  const value = query.get(searchKey) ?? "";
  if (value) items.push([searchKey, value]);
  for (const field of [primary, ...extra]) {
    const selected = current(field);
    if (selected) items.push([field.key, field.options.find(([key]) => key === selected)?.[1] ?? selected]);
  }
  const count = extra.filter(current).length;
  function update(values: Record<string, string>, replace = false) {
    const next = new URLSearchParams(query);
    next.delete("page");
    for (const [key, val] of Object.entries(values)) {
      if (val) next.set(key, val);
      else next.delete(key);
    }
    setQuery(next, { replace });
  }
  function close() {
    setDraft(null);
    toggle.current?.focus({ preventScroll: true });
  }
  function select(field: Facet, editing = false) {
    return <label key={field.key}>{field.label}
      <select className="site-field" value={editing ? draft?.[field.key] : current(field)}
        onChange={event => {
          const selected = event.target.value;
          if (editing) setDraft({ ...draft, [field.key]: selected });
          else update({ [field.key]: selected });
        }}>
        <option value="">{field.all}</option>
        {field.options.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>;
  }
  return <div className="gm-filters mod-filter-bar" data-selection-ignore="true"
    onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing && draft) {
        event.preventDefault();
        close();
      }
    }}>
    <SearchField caption="检索 MOD" label="检索 MOD" inputRef={search} value={value} maxLength={512}
      onValue={term => update({ [searchKey]: term }, true)} placeholder="名称、问题、PR 编号或人员" />
    {select(primary)}
    <button className="field-button" ref={toggle} type="button" aria-expanded={!!draft} aria-controls={id}
      onClick={() => draft ? close() : setDraft(Object.fromEntries(extra.map(field => [field.key, current(field)])))}>
      更多筛选{count ? `（${count}）` : ""}<ChevronDown size={16} aria-hidden />
    </button>
    <form hidden={!draft} className="gm-extra" id={id} data-filter-panel={draft ? "" : undefined} onSubmit={event => {
      event.preventDefault();
      if (draft) update(draft);
      close();
    }}>
      {extra.map(field => select(field, !!draft))}
      <div>
        <button className="field-button" type="button" onClick={close}>取消</button>
        <button className="field-button" type="submit">应用筛选</button>
      </div>
    </form>
    <ActiveFilters items={items} remove={key => {
      setDraft(null);
      update({ [key]: "" });
      search.current?.focus();
    }} reset={() => {
      setDraft(null);
      setQuery(reset);
      search.current?.focus();
    }} />
  </div>;
}
