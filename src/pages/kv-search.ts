// Conditions are indexed as measured, not inferred from a substring in an ID,
// an offered load, a neighbouring benchmark or a hash in a source citation.
export type KvConditions = {
  formats: readonly string[];
  lengths: readonly string[];
  concurrency?: number;
  metrics?: readonly string[];
  platform?: string;
};

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase()
    // Keep thousands together without treating the 2 in "910B2,512" as a number.
    .replace(/\b\d{1,3}(?:,\d{3})+(?!\d)/g, digits => digits.replaceAll(",", ""))
    .replace(/(\d+)\s+k\b/g, "$1k")
    .replace(/(?:昇腾|ascend)\s*(a[235]|910b2)\b/g, "昇腾 $1")
    .replace(/nvidia\s*([hab][12]00)\b/g, "nvidia $1")
    .replace(/首(?:字|个?\s*token|词元)(?:等待|延[迟时]|时延)?/g, "ttft")
    .replace(/并发(?:度|数)?\s*[:=]?\s*(\d+)/g, "并发$1")
    .replace(/(\d+)\s*(?:-?bits?\b|位)/g, "$1位")
    .replace(/per[-_ ](?:attention[-_ ])?head\b/g, "按头")
    .replace(/按注意力头/g, "按头")
    .replace(/动态\s*int8/g, "动态int8 动态量化");
}

export function kvTerms(keyword: string) {
  return normalize(keyword).split(/[\s,、;]+/).filter(Boolean);
}

export function kvMatcher(keyword: string) {
  const terms = kvTerms(keyword);
  if (!terms.length && keyword.trim()) return () => false;
  return (text: string, conditions?: KvConditions) => {
    const clean = normalize(text.replace(/https?:\/\/\S+|\b(?=[a-f\d]*[a-f])[a-f\d]{7,64}\b/gi, " "));
    const merged = clean.replace(/\s+/g, "");
    return terms.every(term => {
      // A comparison in the text may name another device.
      if (conditions && /^(?:h100|b200|a100|a[235]|b70|910b2|a6000|nvidia|intel|昇腾|ascend)$/.test(term)) {
        return normalize(conditions.platform ?? "").split(/\s+/).includes(term === "ascend" ? "昇腾" : term);
      }
      // A3B is a model suffix, not the Ascend A3 platform.
      if (/^a[235]$/.test(term)) return clean.match(/\ba[235]\b/g)?.includes(term);
      if (conditions && ["ttft", "tpot", "itl"].includes(term)) return conditions.metrics?.includes(term) ?? false;
      if (conditions?.metrics?.includes(term)) return true;
      const concurrency = /^并发(\d+)$/.exec(term);
      if (concurrency) {
        return conditions ? conditions.concurrency === Number(concurrency[1])
          : clean.match(/并发\d+/g)?.includes(term);
      }
      if (/^(?:c8|int[2348]|fp[48]|bf16|fp16|mxfp8|nvfp4)$/.test(term)) {
        return conditions ? conditions.formats.includes(term)
          : clean.match(/(?:mxfp8|nvfp4|int[2348]|bf16|fp16|fp[48]|c8)(?!\d)/g)?.includes(term);
      }
      if (/^\d+k$/.test(term)) {
        return conditions ? conditions.lengths.includes(term) : clean.match(/\d+k\b/g)?.includes(term);
      }
      if (/^\d+位$/.test(term)) return clean.match(/\d+位/g)?.includes(term);
      if (/^\d+$/.test(term)) {
        return conditions?.lengths.includes(term) || clean.match(/\d+/g)?.includes(term);
      }
      return merged.includes(term);
    });
  };
}
