// @vitest-environment node
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import reportSchema from "../schemas/DailyReport.schema.json";
import normalReport from "../public/data/normal/report.json";
import pendingReport from "../public/data/pending/report.json";
import { createSchemaValidator, type JsonSchema } from "./json-schema-validator";
import { isFullDate, validReport } from "./report-validator";

const ajv = new Ajv2020({ strict: false, coerceTypes: false });
describe("schema interpreter edge semantics and fail-closed guards", () => {
  it.each([
    true, false,
    { anyOf: [{ type: "number" }, { type: "integer" }] },
    { oneOf: [{ type: "number" }, { type: "integer" }] },
    { allOf: [{ minimum: 1 }, { maximum: 2 }] },
    { if: { type: "string" }, then: { minLength: 2 }, else: { const: null } },
    { const: { a: [1, null], b: true } },
    { enum: [[1, "x"], { b: true, a: [1, null] }] },
    { type: ["string", "null"], minLength: 1, maxLength: 2 },
    { type: "array", minItems: 1, maxItems: 2, items: { type: "integer" } },
    { type: "object", properties: { n: { type: "number" } }, additionalProperties: { type: "string" } },
    { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 3 },
    { $defs: { "a/b~c": { type: "string" } }, $ref: "#/$defs/a~1b~0c", maxLength: 2 },
  ] satisfies JsonSchema[])("matches Ajv on %j", rule => {
    const golden = ajv.compile(rule), safe = createSchemaValidator(rule);
    for (const value of [null, false, true, -1, 0, 1, 1.5, 2, 3, "", "x", "😀", "😀😀", "😀😀😀", [], [1], [1, "x"], {}, { n: 2, other: "x" }, { b: true, a: [1, null] }]) {
      expect(safe(value), JSON.stringify(value)).toBe(Boolean(golden(value)));
    }
  });
  it.each(["not", "minProperties", "unevaluatedProperties", "patternProperties", "dependentRequired", "uniqueItems", "contains", "prefixItems", "multipleOf", "$dynamicRef"])("fails closed on an unimplemented keyword: %s", keyword => {
    expect(() => createSchemaValidator({ $defs: { future: { [keyword]: true } } })).toThrow(`Unsupported schema keyword: ${keyword}`);
  });
  it("rejects unresolved references, external references, unsupported types and formats", () => {
    expect(() => createSchemaValidator({ $ref: "#/$defs/missing" })).toThrow("Missing schema reference");
    expect(() => createSchemaValidator({ $ref: "https://example.test/schema" })).toThrow("Unsupported schema reference");
    expect(() => createSchemaValidator({ type: "future" })).toThrow("Unsupported schema type");
    expect(() => createSchemaValidator({ properties: { x: { format: "date-time" } } })).toThrow("Unsupported schema format");
    expect(() => createSchemaValidator({ pattern: "[" })).toThrow();
  });
  it("guards unsupported keywords across every subschema location", () => {
    for (const rule of [
      { properties: { x: { not: true } } }, { items: { not: true } }, { additionalProperties: { not: true } },
      { anyOf: [{ not: true }] }, { oneOf: [{ not: true }] }, { allOf: [{ not: true }] },
      { if: { not: true } }, { then: { not: true } }, { else: { not: true } },
    ]) expect(() => createSchemaValidator(rule)).toThrow("Unsupported schema keyword: not");
  });
  it("does not add defaults, coerce types or remove additional fields", () => {
    const safe = createSchemaValidator({ type: "object", properties: { x: { type: "number", default: 1 } }, additionalProperties: false });
    const empty = {}; expect(safe(empty)).toBe(true); expect(empty).toEqual({});
    const invalid = { x: "1", extra: true }; expect(safe(invalid)).toBe(false); expect(invalid).toEqual({ x: "1", extra: true });
  });
});

describe("finite numbers, own properties and cyclic schema initialization", () => {
  // These options define the hardened boundary for values outside JSON transport.
  const golden = new Ajv2020({ strict: false, strictNumbers: true, ownProperties: true, coerceTypes: false });
  const specialKeys = ["toString", "constructor", "__proto__"];
  it.each([NaN, Infinity, -Infinity])("rejects non-finite number %s like strictNumbers Ajv", value => {
    const safe = createSchemaValidator({ type: "number" }), reference = golden.compile({ type: "number" });
    expect(safe(value)).toBe(false); expect(safe(value)).toBe(Boolean(reference(value)));
  });
  it("keeps finite numeric boundaries valid without coercion", () => {
    const rule = { type: "number" }, safe = createSchemaValidator(rule), reference = golden.compile(rule);
    for (const value of [-Number.MAX_VALUE, -1, -0, 0, Number.MIN_VALUE, 1.5, Number.MAX_VALUE, "1", null, true]) {
      expect(safe(value)).toBe(Boolean(reference(value)));
    }
  });
  it("rejects non-finite values inside unions, properties and array items", () => {
    for (const rule of [
      { type: ["number", "null"] },
      { type: "object", properties: { n: { type: "number" } } },
      { type: "array", items: { type: "number" } },
    ]) {
      const safe = createSchemaValidator(rule), reference = golden.compile(rule);
      for (const n of [NaN, Infinity, -Infinity]) {
        const value = rule.type === "object" ? { n } : rule.type === "array" ? [n] : n;
        expect(safe(value)).toBe(false); expect(safe(value)).toBe(Boolean(reference(value)));
      }
    }
  });
  it.each(specialKeys)("requires an own, defined %s property", key => {
    const rule = { type: "object", required: [key] }, safe = createSchemaValidator(rule), reference = golden.compile(rule);
    for (const value of [{}, Object.create({ [key]: "inherited" }), { [key]: undefined }]) {
      expect(safe(value)).toBe(false); expect(safe(value)).toBe(Boolean(reference(value)));
    }
    for (const value of [{ [key]: "own" }, Object.assign(Object.create(null), { [key]: "own" }), Object.defineProperty({}, key, { value: "own" })]) {
      expect(safe(value)).toBe(true); expect(safe(value)).toBe(Boolean(reference(value)));
    }
  });
  it.each(specialKeys)("validates only own %s properties", key => {
    const constraint = { type: "string" }, rule = { type: "object", properties: { [key]: constraint } };
    // Ajv filters properties.__proto__ internally. Its equivalent pattern rule
    // checks that literal JSON key without inheriting the library's exception.
    const reference = golden.compile(key === "__proto__" ? { type: "object", patternProperties: { "^__proto__$": constraint } } : rule);
    const safe = createSchemaValidator(rule);
    for (const [value, expected] of [
      [{}, true], [Object.create({ [key]: 123 }), true], [{ [key]: "own" }, true],
      [{ [key]: 123 }, false], [{ [key]: null }, false],
    ] as const) {
      expect(safe(value)).toBe(expected); expect(safe(value)).toBe(Boolean(reference(value)));
    }
  });
  it.each(specialKeys)("checks only own enumerable %s extra properties", key => {
    for (const additionalProperties of [false, { type: "integer" }]) {
      const rule = { type: "object", properties: { declared: { type: "string" } }, additionalProperties };
      const safe = createSchemaValidator(rule), reference = golden.compile(rule);
      for (const value of [
        {}, Object.create({ [key]: "inherited" }), { [key]: "invalid extra" }, { [key]: 1 },
        Object.defineProperty({}, key, { value: "non-enumerable" }),
      ]) expect(safe(value)).toBe(Boolean(reference(value)));
    }
  });
  it("accepts JSON objects with all three special keys without changing their prototype", () => {
    const properties = Object.fromEntries(specialKeys.map(key => [key, { type: "string" }]));
    const rule = { type: "object", properties, required: specialKeys, additionalProperties: false };
    const { __proto__: protoConstraint, ...ordinaryProperties } = properties;
    const reference = golden.compile({ ...rule, properties: ordinaryProperties, patternProperties: { "^__proto__$": protoConstraint } });
    const safe = createSchemaValidator(rule), value = JSON.parse('{"toString":"own","constructor":"own","__proto__":"own"}');
    const prototype = Object.getPrototypeOf(value);
    expect(safe(value)).toBe(true); expect(safe(value)).toBe(Boolean(reference(value)));
    expect(Object.getPrototypeOf(value)).toBe(prototype); expect(Object.keys(value)).toEqual(specialKeys);
  });
  it("initializes a cyclic schema object and matches an equivalent recursive Ajv reference", () => {
    const recursive: JsonSchema = { type: "object", properties: {} };
    recursive.properties!.child = recursive;
    const safe = createSchemaValidator(recursive);
    const reference = golden.compile({ $defs: { node: { type: "object", properties: { child: { $ref: "#/$defs/node" } } } }, $ref: "#/$defs/node" });
    for (const value of [{}, { child: {} }, { child: { child: {} } }, { child: null }, { child: 1 }, null, []]) {
      expect(safe(value)).toBe(Boolean(reference(value)));
    }
  });
  it("still checks unsupported keywords after encountering a cyclic schema branch", () => {
    const recursive: JsonSchema = { type: "object", properties: {} };
    recursive.properties!.child = recursive;
    recursive.properties!.future = { not: true };
    expect(() => createSchemaValidator(recursive)).toThrow("Unsupported schema keyword: not");
  });
});

describe("legacy report validation also stays CSP safe", () => {
  const reportAjv = new Ajv({ allErrors: true }); addFormats(reportAjv);
  const golden = reportAjv.compile(reportSchema);
  it("matches ajv-formats Gregorian dates, including leap years and invalid boundaries", () => {
    const date = reportAjv.compile({ type: "string", format: "date" });
    for (const value of ["1900-02-29", "2000-02-29", "2024-02-29", "2025-02-29", "2024-04-31", "2024-13-01", "2024-01-00", "2024-1-01", "2024-01-01Z"]) {
      expect(isFullDate(value), value).toBe(Boolean(date(value)));
    }
  });
  it("matches report schema constraints without mutating report data", () => {
    const report = { day: "2024-02-29", synthetic: false, coverage_notice: null, summary: "", chapters: [], numbers: {}, diagram_numbers: {} };
    for (const value of [report, { ...report, day: "2025-02-29" }, { ...report, synthetic: "false" }, { ...report, numbers: { x: 1 } }, { ...report, extra: true }, { ...report, chapters: [null] }]) {
      expect(validReport(value)).toBe(Boolean(golden(value)));
    }
  });
  it.each([normalReport, pendingReport])("accepts a published report without changing it ($day)", report => {
    const before = structuredClone(report);
    expect(validReport(report)).toBe(true);
    expect(report).toEqual(before);
  });
});
