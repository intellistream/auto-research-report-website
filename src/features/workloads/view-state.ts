// Navigation-only form values, scoped to one mounted workspace session and
// one history entry. Never retain files, reports, traffic or command output.
type Selection = { values: Map<string, string>; open: boolean; page: number };
const recent = new WeakMap<object, Map<string, Selection>>();
const fields = [
  ".wp-arm", ".ex-file", ".ex-manual input", ".ex-type", ".ex-other", ".ex-mod",
  ".ex-second", ".ex-goal", ".ex-threshold",
];

export function retainSelection(session: object, key: string, host: HTMLElement, route: string) {
  if (!route.startsWith("instances")) return;
  const root = host.firstElementChild?.shadowRoot;
  if (!root) return;
  const detail = route.startsWith("instances/detail/");
  const panel = root.querySelector(detail ? "#wl-panel" : "#instance-finder");
  if (!panel) return;
  const selectors = detail ? fields : [
    "#instance-domain", "#instance-family", "#instance-factor", "#instance-transfer",
    "#instance-use", "#instance-source", "#instance-output", "#instance-kind", "#instance-q",
  ];
  const cache = recent.get(session) ?? new Map<string, Selection>();
  recent.set(session, cache);
  const saved = cache.get(key);
  const get = (selector: string) => panel.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
  const steps = () => panel.querySelector<HTMLDetailsElement>(".experiment-steps");
  if (saved) {
    // Restoring the input group first recomputes the currently allowed MODs.
    for (const [selector, value] of saved.values) {
      const field = get(selector);
      if (!field) continue;
      if (field instanceof HTMLInputElement && field.type === "checkbox") {
        if (field.checked === (value === "on")) continue;
        field.checked = value === "on";
      } else {
        if (field.value === value) continue;
        if (field instanceof HTMLSelectElement && !Array.from(field.options).some(o => o.value === value)) continue;
        field.value = value;
      }
      field.dispatchEvent(new Event(field.type === "search" || field.type === "number" ? "input" : "change", { bubbles: true }));
    }
    const section = steps();
    if (section) section.open = saved.open;
    const next = panel.querySelector<HTMLButtonElement>("#instance-next");
    for (let i = 1; next && !next.disabled && i < saved.page; i++) next.click();
  }
  return () => {
    const values = new Map<string, string>();
    for (const selector of selectors) {
      const field = get(selector);
      if (field) values.set(selector, field instanceof HTMLInputElement && field.type === "checkbox"
        ? field.checked ? "on" : "off" : field.value);
    }
    const page = parseInt(panel.querySelector("#instance-position")?.textContent ?? "1", 10);
    cache.set(key, { values, page, open: !!steps()?.open });
    if (cache.size > 24) cache.delete(cache.keys().next().value!);
  };
}
