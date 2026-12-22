import { formatStudioCopy } from "./studio-copy.js";

// The exported studio replaces a view's markup on navigation. Leave its data,
// selectors and handlers in place and enhance only the mounted field rows.
export function connectDirectoryControls(root) {
  // When the filter is empty there is no factor to chart or link to.
  root.addEventListener("click", event => {
    if (!event.target.closest?.("#fx-compare")) return;
    const choice = root.querySelector("#fx-factor");
    if (choice && !choice.value) {
      const filter = root.querySelector("#fx-search");
      if (root.querySelector("#fx-main")?.hidden && filter) {
        filter.value = "";
        filter.dispatchEvent(new Event("input", { bubbles: true }));
        if (choice.value) return;
      }
      event.preventDefault();
      event.stopPropagation();
      filter?.focus();
    }
  }, true);
  function prepare(input) {
    const row = input.closest(".at-tools");
    if (!row || row.querySelector(".portal-clear")) return;
    const clear = document.createElement("button");
    clear.className = "portal-clear";
    clear.type = "button";
    clear.textContent = "清空关键词";
    const label = input.closest("label");
    label.after(clear);
    function reset() {
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus({ preventScroll: true });
    }
    clear.onclick = reset;
    input.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || !input.value) return;
      event.preventDefault();
      reset();
    });
    const view = row.closest(".view");
    const status = document.createElement("p");
    status.className = "portal-status";
    status.setAttribute("role", "status");
    function refresh() {
      clear.disabled = !input.value;
      const domains = view.querySelector("#at-results");
      const mods = row.querySelector(".mod-choice");
      const offers = view.querySelector("#at-offers");
      // The dataset directory already owns its count and export selection.
      if (domains) {
        // Preserve the richer built-in counter where the grouped directory supplies one.
        if (view.querySelector(".portal-status [role=status]")) return;
        status.textContent = domains.querySelectorAll(".at-panel").length + " 个匹配领域";
      }
      else if (mods) status.textContent = mods.options.length + " 个匹配组件";
      else if (offers) {
        const active = view.querySelector("[data-family][aria-pressed=true]");
        status.textContent = (active?.textContent ?? "") + " · 已显示 " + offers.querySelectorAll(".at-offer").length + " 组负载";
      }
    }
    refresh();
    if (status.textContent) row.after(status);
    listeners.set(row, refresh);
  }

  const listeners = new WeakMap();
  function update(event) {
    const view = event.target.closest(".view");
    view?.querySelectorAll(".at-tools").forEach(row => listeners.get(row)?.());
  }
  for (const type of ["input", "change", "click"]) root.addEventListener(type, update);
  const observer = new MutationObserver(records => {
    for (const record of records) for (const added of record.addedNodes) {
      formatStudioCopy(added);
      if (!(added instanceof HTMLElement)) continue;
      const fields = ".at-tools :is(select,input[type=search]), .portal-form :is(select,input), .experiment-review :is(select,input)";
      if (added.matches(fields)) added.classList.add("site-field");
      added.querySelectorAll(fields).forEach(field => field.classList.add("site-field"));
      if (added.matches(".at-tools input[type=search]")) prepare(added);
      added.querySelectorAll(".at-tools input[type=search]").forEach(prepare);
    }
  });
  observer.observe(root, { subtree: true, childList: true });
}
