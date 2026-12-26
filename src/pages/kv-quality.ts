// KVQuant (NeurIPS 2024), p. 7, Table 1, LLaMA-7B only. These are
// the authors' 128K estimates in GB and separate WikiText-2 PPL results.
// Table 1 and §4.1 disagree on ATOM/FlexGen group sizes. Keep row labels.
export const bitWidths = [2, 3, 4] as const;
export type Bits = typeof bitWidths[number];
const byBits = {
  2: { size: 8.0, uniform: 11779, normal: 3210, atomSize: 8.6, atom: 37.37, flexSize: 9.1, flex: 11.09, quant: 7.23, sparseSize: 9.3, sparse: 6.01 },
  3: { size: 12.0, uniform: 10.87, normal: 7.33, atomSize: 12.6, atom: 6.17, flexSize: 13.2, flex: 5.93, quant: 5.87, sparseSize: 13.3, sparse: 5.75 },
  4: { size: 16.0, uniform: 5.98, normal: 5.87, atomSize: 16.6, atom: 5.77, flexSize: 17.3, flex: 5.73, quant: 5.72, sparseSize: 17.3, sparse: 5.69 },
} as const;

const original = { id: "fp16", method: "原始 FP16", label: "原始 FP16", size: 64.0, ppl: 5.68 };

export function qualityRows(bits: Bits) {
  const values = byBits[bits];
  const row = (code: string, method: string, size: number, ppl: number) =>
    ({ id: code + bits, method, label: bits + " 位 · " + method, size, ppl });
  return {
    uniform: row("int", "均匀整数", values.size, values.uniform),
    normal: row("nf", "NormalFloat", values.size, values.normal),
    atom: row("atom", "ATOM", values.atomSize, values.atom),
    flex: row("flex", "FlexGen", values.flexSize, values.flex),
    quant: row("kv", "KVQuant", values.size, values.quant),
    sparse: row("out", "KVQuant + 1% 异常值", values.sparseSize, values.sparse),
  };
}

export const qualityTable = (bits: Bits) => [original, ...Object.values(qualityRows(bits))];
export const qualityChoices = [original, ...bitWidths.flatMap(bits => Object.values(qualityRows(bits)))];
export const qualityPairId = "kv-quality-pair";

// Methods in the same table do not share numerical results. Treat KVQuant
// as the paper name when another method is explicitly named.
export function matchQualityRows(bits: Bits, terms: string[]) {
  const methods = ["atom", "flexgen", "均匀整数", "normalfloat", "异常值", "fp16"].filter(term => terms.includes(term));
  if (!methods.length && terms.includes("kvquant")) methods.push("kvquant");
  const amounts = terms.filter(term => /^\d+(?:\.\d+)?(?:gb|ppl)?$/.test(term));
  return qualityTable(bits).filter(row => {
    if (methods.length && !methods.some(method => row.method.toLowerCase().includes(method))) return false;
    return amounts.every(term => {
      const value = Number.parseFloat(term);
      if (term.endsWith("gb") || terms.includes("gb") && amounts.length === 1) return value === row.size;
      if (term.endsWith("ppl") || terms.includes("ppl") && amounts.length === 1) return value === row.ppl;
      return value === row.ppl || value === row.size;
    });
  });
}

export function qualityPair(key?: string | null) {
  if (!key) return;
  const parts = key.split(".");
  if (parts.length !== 2) return;
  const first = qualityChoices.find(row => row.id === parts[0]);
  const second = qualityChoices.find(row => row.id === parts[1]);
  if (first && second) return { first, second, key };
}

export const formatPpl = (value: number) => value.toLocaleString("en", {
  minimumFractionDigits: value >= 1000 && Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2,
});
