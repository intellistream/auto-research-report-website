import { expect, it, vi } from "vitest";
import { getResearchSkillDisplay, summarizeResearchQuestion } from "./workbench-skill-display";

it("distinguishes the four research skills with labels and icon identifiers", () => {
  const displays = ["paper_reading", "problem_definition", "method_design", "review_diagnosis"].map(getResearchSkillDisplay);
  expect(displays.map(display => display.label)).toEqual(["精读论文", "定义问题", "设计方法", "审稿诊断"]);
  expect(new Set(displays.map(display => display.icon)).size).toBe(4);
});

it.each(["deep_research", "future_skill", "__proto__", "constructor", "", null, undefined, 42])("uses a neutral fallback for %s", value => {
  expect(getResearchSkillDisplay(value)).toEqual({ label: "研究任务", icon: "file-text" });
});

it("compacts whitespace in a short question without claiming a finding", () => {
  expect(summarizeResearchQuestion("  KV 缓存\n有什么限制？  ")).toMatchObject({ preview: "KV 缓存 有什么限制？", expandable: false, missing: false });
  expect(summarizeResearchQuestion(" \n ")).toMatchObject({ preview: "", expandable: false, missing: true });
});

it("offers expansion only beyond the preview boundary and preserves Unicode code points", () => {
  expect(summarizeResearchQuestion("问".repeat(64))).toMatchObject({ preview: "问".repeat(64), expandable: false });
  const question = "🚀".repeat(65);
  expect(summarizeResearchQuestion(question)).toMatchObject({ preview: "🚀".repeat(64) + "…", expandable: true });
  expect(question).toHaveLength(130);
});

it.each([null, undefined, 42, {}])("treats %s as missing instead of converting it into a question", question => {
  expect(summarizeResearchQuestion(question)).toMatchObject({ preview:"", excerpt:"", missing:true, expandable:false, possiblyTruncated:false });
});

it("warns at the raw history code point limit, independently of grapheme count", () => {
  expect(summarizeResearchQuestion("问".repeat(119)).possiblyTruncated).toBe(false);
  expect(summarizeResearchQuestion("问".repeat(120)).possiblyTruncated).toBe(true);
  expect(summarizeResearchQuestion("🚀".repeat(120)).possiblyTruncated).toBe(true);
  expect(summarizeResearchQuestion("e\u0301".repeat(60))).toMatchObject({ expandable:false, possiblyTruncated:true });
});

it.each(["e\u0301", "👩‍🔬", "👨‍👩‍👧‍👦"])("keeps the %s grapheme intact at the preview boundary", grapheme => {
  const boundary = "a".repeat(63) + grapheme;
  expect(summarizeResearchQuestion(boundary)).toMatchObject({preview:boundary,expandable:false});
  expect(summarizeResearchQuestion(boundary + "z")).toMatchObject({preview:boundary + "…",expandable:true});
});

it("bounds a 20,000-emoji preview without losing the supplied excerpt", () => {
  const question = "🚀".repeat(20_000);
  expect(summarizeResearchQuestion(question)).toEqual({preview:"🚀".repeat(64) + "…",expandable:true,
    excerpt:question,missing:false,possiblyTruncated:true});
});

it("falls back to code points if Segmenter is unavailable", () => {
  vi.stubGlobal("Intl", {Segmenter:undefined});
  try {
    expect(summarizeResearchQuestion("🚀".repeat(65))).toMatchObject({preview:"🚀".repeat(64) + "…",expandable:true});
  } finally { vi.unstubAllGlobals(); }
});

it.each(["e\u0301", "e\u0301\u0327", "👩‍🔬", "👨‍👩‍👧‍👦", "👩🏽‍🔬", "🇨🇳", "1️⃣", "1\u20e3", "#️⃣", "✈︎", "✈️", "a\u{e0100}"])(
  "keeps the whole fallback grapheme %s with and without an extra final character", grapheme => {
    vi.stubGlobal("Intl", {Segmenter:undefined});
    try {
      const boundary = "a".repeat(63) + grapheme;
      expect(summarizeResearchQuestion(boundary)).toMatchObject({preview:boundary,expandable:false});
      expect(summarizeResearchQuestion(boundary+"x")).toMatchObject({preview:boundary+"…",expandable:true});
    } finally {vi.unstubAllGlobals();}
  });

it("pairs fallback regional indicators instead of joining an entire flag run", () => {
  vi.stubGlobal("Intl", {Segmenter:undefined});
  try {
    const boundary = "a".repeat(63) + "🇨🇳";
    expect(summarizeResearchQuestion(boundary+"🇺🇸")).toMatchObject({preview:boundary+"…",expandable:true});
    expect(summarizeResearchQuestion(boundary+"🇺")).toMatchObject({preview:boundary+"…",expandable:true});
  } finally {vi.unstubAllGlobals();}
});

it("handles 20,000 rockets and long combining or ZWJ chains without Segmenter", () => {
  vi.stubGlobal("Intl", {Segmenter:undefined});
  try {
    const rockets = "🚀".repeat(20_000);
    const preview = summarizeResearchQuestion(rockets);
    expect(preview).toMatchObject({preview:"🚀".repeat(64)+"…",excerpt:rockets,expandable:true});
    expect(preview.preview).not.toMatch(/[\ud800-\udfff]/u);
    const combining = "a" + "\u0301".repeat(20_000);
    expect(summarizeResearchQuestion(combining)).toMatchObject({preview:combining,expandable:false});
    const chain = "👩" + "‍🔬".repeat(20_000);
    expect(summarizeResearchQuestion(chain)).toMatchObject({preview:chain,expandable:false});
    expect(summarizeResearchQuestion(" \n \t ")).toMatchObject({preview:"",missing:true,expandable:false});
  } finally {vi.unstubAllGlobals();}
});
