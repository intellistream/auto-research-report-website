import assert from "node:assert/strict";
import test from "node:test";
import { additions } from "../design/css.mjs";
import { classify } from "../design/inspect.mjs";

test("design CSS checks new declarations without charging for identical existing ones", () => {
  const old = ".card { gap: 8px; color: red }";
  assert.deepEqual(additions(old, ".card {\n gap: 8px; color: blue }"), []);
  assert.equal(additions(old, old + old).length, 1);
  assert.equal(additions(old, "@media (width < 40rem) {" + old + "}").length, 1);
  assert.equal(additions(old, ".other { gap: 8px }").length, 1);
});

test("reformatting preserves the legacy budget without merging different selectors", () => {
  const before = "@media (width:600px) { .a .b, .c>.d { margin: 0  4px; width: min(8rem,100%) } }";
  const formatted = "@media (width: 600px) { .a .b,\n  .c > .d { margin: 0 4px; width: min(8rem, 100%) } }";
  assert.deepEqual(additions(before, formatted), []);
  assert.equal(additions(before, formatted.replace(".a .b", ".a.b")).length, 2);
});

test("ignore zero, token names and 1px boxes but check offsets and token fallbacks", () => {
  const css = `.x {
    width: 1px; block-size: 1px; padding: 0px -0.0rem; gap: var(--gap-8px);
    margin: -1px; padding: 1px; height: calc(100% - 2px); gap: var(--gap-8px, 9px);
  }`;
  assert.deepEqual(additions("", css).map(hit => hit.declaration),
    ["margin: -1px", "padding: 1px", "height: calc(100% - 2px)", "gap: var(--gap-8px, 9px)"]);
});

test("design CSS checks logical spacing, font, corner and control dimensions", () => {
  const css = `.card {
    margin-inline: 0 -.25rem; padding: var(--pad) 3px; row-gap: 2em;
    font-size: clamp(.8rem, 2vw, 1rem); border-top-left-radius: 7px;
    min-block-size: 40px;
  }`;
  assert.equal(additions("", css).length, 6);
  assert.deepEqual(additions("", `:root { --size: 2rem }
    .card { border: 1px solid; margin: 0 auto; gap: var(--space); width: 100%;
      padding: env(safe-area-inset-top); min-height: var(--size); border-radius: 50% }`), []);
});

test("a reviewed hit cannot hide a new center collision, duplicate or another viewport", () => {
  const old = { rule: "blocked", target: "button.open", by: "button.ai", point: "right" };
  const baseline = ["home-320 button.open button.ai right"];
  const hits = [{ ...old }, { ...old }, { ...old, point: "center" }, { rule: "overflow", px: 5 }];
  classify("home-320", hits, baseline);
  assert.deepEqual(hits.map(hit => !!hit.known), [true, false, false, false]);
  classify("home-390", [old], baseline);
  assert.equal(old.known, undefined);
});
