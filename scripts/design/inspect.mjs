// Runs inside Chromium. Measure hit targets rather than comparing screenshot pixels.
export function inspect() {
  const root = document.documentElement;
  const errors = [], warnings = [];
  function label(el) {
    if (el.classList.length) return el.localName + "." + el.classList[0];
    const owner = el.parentElement?.closest("[class]")?.classList[0];
    return owner ? "." + owner + "/" + el.localName : el.localName;
  }
  const overflow = root.scrollWidth - root.clientWidth;
  if (overflow > 1) errors.push({ rule: "overflow", px: overflow });
  const brand = document.querySelector(".site-brand-text strong");
  if (brand?.clientWidth && brand.scrollWidth > brand.clientWidth + 1) {
    warnings.push({ rule: "brand-truncated", available: brand.clientWidth, needed: brand.scrollWidth });
  }
  const targets = "button, a[href], input, select, summary, [role=button], [role=tab]";
  for (const el of document.querySelectorAll(targets)) {
    const r = el.getBoundingClientRect();
    const y = r.y + r.height / 2;
    if (el.matches(":disabled, [aria-disabled=true]") || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
      || !r.width || !r.height || y < 0 || y >= root.clientHeight || el.getClientRects().length > 1) continue;
    const x = r.x + r.width / 2;
    if (x < 0 || x >= root.clientWidth || getComputedStyle(el).pointerEvents === "none") continue;
    const target = label(el);
    if (matchMedia("(pointer: coarse)").matches && el.matches("button, select, [role=tab]") && Math.min(r.width, r.height) < 43.5) {
      warnings.push({ rule: "touch", target, width: Math.round(r.width), height: Math.round(r.height) });
    }
    // A row can be clickable in the middle while its disclosure arrow opens the assistant.
    const points = [["center", x, y]];
    if (r.width >= 40) points.push(["right", r.right - 20, y]);
    for (const [point, left, top] of points) {
      const hit = document.elementFromPoint(left, top);
      if (!hit || el.contains(hit) || !document.elementsFromPoint(left, top).includes(el)) continue;
      const blocker = hit.closest(targets) || hit;
      errors.push({ rule: "blocked", target, by: label(blocker), point, x: Math.round(left), y: Math.round(top) });
      break;
    }
  }
  return { errors, warnings };
}

// One allowance per reviewed target, breakpoint, blocker and hit point. No render/overflow exemptions.
export function classify(id, errors, baseline) {
  const remaining = new Set(baseline);
  for (const e of errors) {
    if (e.rule === "blocked" && remaining.delete([id, e.target, e.by, e.point].join(" "))) e.known = true;
  }
}
