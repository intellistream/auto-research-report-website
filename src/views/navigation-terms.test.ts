import { expect, it } from "vitest";
import { navigationTerm, normalizeTerms } from "../navigation-terms";

it.each([
  ["推测解码", "投机解码", "Speculative Decoding"],
  ["P/D 分离", "PD 分离", "P / D分离"],
  ["KV 复用", "KV 缓存复用", "KV cache reuse"],
])("matches aliases for %s while keeping source titles intact", (name, alias, english) => {
  expect(navigationTerm(alias)).toBe(name);
  expect(navigationTerm(alias + "的原理")).toBe(alias + "的原理");
  expect(normalizeTerms(alias)).toBe(normalizeTerms(name));
  expect(normalizeTerms(english)).toBe(normalizeTerms(name));
});
