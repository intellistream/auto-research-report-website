// Conditions are indexed as measured, not inferred from a substring in an ID,
// an offered load, a neighbouring benchmark or a hash in a source citation.
export type KvConditions = {
  formats: readonly string[];
  // Each source defines its own aliases (4K can mean 4,000 or 4,096).
  inputs?: readonly string[];
  outputs?: readonly string[];
  estimatedLengths?: readonly string[];
  questions?: number;
  scores?: Readonly<Record<string, string>>; // Correct / total for each KV format.
  deviceCount?: number; // Reported physical cards, independent of TP and logical device count.
  requests?: number; // Requests issued in one run, excluding warmup.
  requestScope?: { label: string; formats: readonly string[] }; // Count may apply to only one arm.
  concurrency?: number;
  prefixCachePercent?: number;
  sharedPrefixPercent?: number; // Prompt overlap and cache settings are distinct.
  limits?: readonly number[];
  inFlight?: readonly number[];
  metrics?: readonly string[];
  platform?: string;
};

// In "并发 8，200 题" the two labels bind different numbers. Keep thousands
// intact inside either field, e.g. "输入 4,096，200 题" or a standalone "1,200 题".
const beforeSampleCount = /((?:(?:输入|输出)(?:长度)?|卡数|题数|请求数|并发(?:度|数|上限)?|在途(?:请求数?|数)?)\s*[:=为是]?\s*约?\s*\d+(?:,\d{3})*(?:\.\d+)?),(?=\d{3}\s*(?:题|(?:个|条|次)?请求|requests?\b))/g;

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase()
    .replace(/(\d+)\s*道\s*题/g, "$1题")
    .replace(/并发(?:度|数)?\s*[:=为是]?\s*(\d+)/g, "并发$1")
    .replace(beforeSampleCount, "$1 ")
    .replace(/(\d)\s+%/g, "$1%")
    .replace(/−(?=\d+(?:\.\d+)?%)/g, "-")
    .replace(/(\d)\s*\/\s*(?=\d)/g, "$1/")
    // A pasted pair of scores, e.g. 194/200,195/200, has a separator between fractions.
    .replace(/(\d+\/\d+)\s*[,→]\s*(?=(?:\d+\/\d+|bf16|int8)\b)/g, "$1 ")
    .replace(/\b(bf16|int8)\s*[:=为是]\s*(?=(?:答对\s*)?\d+\/\d+\b)/g, "$1 ")
    // Keep thousands together without treating the 2 in "910B2,512" as a number.
    .replace(/\b\d{1,3}(?:,\d{3})+(?!\d)/g, digits => digits.replaceAll(",", ""))
    .replace(/(\d+)\s+k\b/g, "$1k")
    .replace(/(?:昇腾|ascend)\s*(a[235]|910b2)\b/g, "昇腾 $1")
    .replace(/nvidia\s*([hab][12]00)\b/g, "nvidia $1")
    .replace(/首(?:个?\s*(?:token|词元)|字)(?:\s*(?:等待(?:时间)?|延[迟时]|时延|耗时|时间))?/g, "ttft")
    .replace(/(?:平均)?(?:每个)?后续(?:每个)?\s*(?:token|词元)\s*(?:的)?(?:平均)?(?:生成)?(?:用时|时间|耗时|延迟|时延)|后续耗时/g, "tpot")
    .replace(/相邻(?:两个)?(?:输出)?\s*(?:token|词元)\s*(?:之间的)?(?:时间|间隔)|生成间隔/g, "itl")
    .replace(/吞吐量/g, "吞吐")
    .replace(/(?:\bppl|困惑度)\s*[:=为是]?\s*(?=\d)/g, " ppl ")
    .replace(/(\d)\s*(?:ppl\b|困惑度)/g, "$1 ppl ")
    .replace(/第\s*99\s*百分位|p\s+99\b/g, "p99")
    .replace(/kv[\s_-]*cache\b/g, "kv")
    .replace(/(\d+)\s*(?:-?bits?\b|位)/g, "$1位")
    .replace(/per[-_ ](?:attention[-_ ])?head\b/g, "按头")
    .replace(/按注意力头/g, "按头")
    .replace(/动态\s*int8/g, "动态int8 动态量化");
}

const splitTerms = (text: string) => text.split(/[\s,、;·()]+/).filter(Boolean);

// Attach each quantity to its own column before selecting an evidence row
// or offering to drop a condition. Reserve "9.1 GB" first in "11.09 PPL 9.1 GB".
function measuredFields(input: string) {
  return normalize(input)
    .replace(/\b(\d+(?:\.\d+)?)\s*gb\b/g, "$1gb")
    .replace(/\bppl\s+(\d+(?:\.\d+)?)(?![\w.位%/])/g, "$1ppl")
    .replace(/\b(\d+(?:\.\d+)?)\s+ppl\b/g, "$1ppl");
}

export const kvTerms = (keyword: string) => splitTerms(measuredFields(keyword));

const kvFormat = /^(?:c8|int[2348]|fp[48]|bf16|fp16|mxfp8|nvfp4)$/;
const cardCounts: Record<string, string> = { 单: "1", 一: "1", 双: "2", 两: "2", 二: "2", 四: "4", 八: "8" };

function conditionTerms(normalized: string) {
  // Keep a role and its value together even when pasted from a sentence.
  // A slash between two bare integers may denote a score (142/200).
  // Only read a pair as lengths with explicit field names or a K suffix.
  const lengths = normalized
    .replace(/输入\s*\/\s*输出\s*[:=为是]?\s*(\d+k?)\s*\/\s*(\d+k?)\b/g, " 输入$1 输出$2 ")
    .replace(/(?:^|[\s,、;·(])(\d+k)\s*\/\s*(\d+k?)\b/g, " 输入$1 输出$2 ")
    .replace(/\/(?=\s*(?:输入|输出)\s*\d)/g, " ");
  return splitTerms(lengths
    // A labelled score describes one arm. The other arm may have a different count.
    .replace(/\b(bf16|int8)\s+(?:答对\s*)?(\d+\/\d+)\b/g, " $1:$2 ")
    // Leave the last digit of a model name (A3, 910B2) attached to that name.
    .replace(/(\b\d+|[单一双两二四八])\s*(?:(?:张\s*)?(?:物理\s*)?卡(?!片)|张(?:\s*物理)?(?=$|[\s,、;·)a-z]|昇腾))/g,
      (_, n: string) => " " + (cardCounts[n] ?? n) + "卡 ")
    .replace(/卡数\s*[:=为是]?\s*(\d+)\b/g, " $1卡 ")
    .replace(/(输入|输出)(?:长度)?\s*[:=为是]?\s*约?\s*(\d+k?)(?![\d.])(?:\s*(?:个\s*)?(?:tokens?\b|词元)(?!\s*\/))?/g, " $1$2 ")
    .replace(/(?:无|关闭)前缀缓存/g, " 前缀缓存0% ")
    .replace(/无共享前缀/g, " 共享前缀0% ")
    .replace(/(\d+(?:\.\d+)?)%\s*(共享前缀|前缀(?:缓存)?)/g, " $2$1% ")
    .replace(/(共享前缀|前缀(?:缓存)?)(?:比例)?\s*[:=为是]?\s*(\d+(?:\.\d+)?)%/g, " $1$2% ")
    .replace(/最大并发(?=\d)/g, "并发上限")
    .replace(/(并发上限|在途)(?:数|请求数?)?\s*[:=为是]?\s*(\d+(?:\.\d+)?)/g, " $1$2 ")
    .replace(/并发(\d+)(?![\d.])/g, " 并发$1 ")
    .replace(/(?:^|[\s,、;·(])请求数\s*[:=为是]?\s*(\d+)\b/g, " $1请求 ")
    .replace(/(?:^|[\s,、;·(])(\d+)\s*(?:(?:个|条|次)?请求(?!数|\/)|requests?\b)/g, " $1请求 ")
    .replace(/(?:^|[\s,、;·(])题数\s*[:=为是]?\s*(\d+)\b/g, " $1题 ")
    .replace(/(\d+)\s*题/g, " $1题 "));
}

// A relaxed search is a separate, explicit query. Never orphan a number
// from its field ("输入 16K", "并发 8", "90% 共享前缀", or a labelled score).
export function relaxedQueries(keyword: string) {
  if (!keyword.trim() || keyword.length > 120 || /[#＃]|https?:\/\//i.test(keyword)) return [];
  const fields = conditionTerms(measuredFields(keyword));
  if (fields.length < 2 || fields.length > 6) return [];
  const display = (s: string) => s.replace(/^(?:[ahb]\d+|910b2|gsm8k|ttft|tpot|itl|p99|bf16|fp\d+|int\d+)\b/i, word => word.toUpperCase())
    .replace(/(\d)k\b/g, "$1K").replace(/^(输入|输出|并发上限|并发|在途)(?=\d)/, "$1 ")
    .replace(/^(\d+(?:\.\d+)?)gb$/, "$1 GB").replace(/^(\d+(?:\.\d+)?)ppl$/, "PPL $1")
    .replace(/^flexgen$/, "FlexGen").replace(/^atom$/, "ATOM").replace(/^kvquant$/, "KVQuant");
  return fields.flatMap((term, i) => {
    if (fields.indexOf(term) !== i) return [];
    const retained = fields.filter((_, j) => i !== j);
    if (retained.every(t => ["kv", "kv缓存", "缓存"].includes(t))) return [];
    const query = retained.map(display).join(" ");
    // Some aliases expand into multiple words. Replaying a displayed query
    // must keep exactly the remaining field/value pairs.
    if (conditionTerms(measuredFields(query)).join(" ") !== retained.join(" ")) return [];
    return [{ removed: display(term), query }];
  });
}

export function kvMatcher(keyword: string) {
  const normalized = normalize(keyword);
  const terms = splitTerms(normalized);
  if (!terms.length && keyword.trim()) return () => false;
  const filters = conditionTerms(normalized);
  const formats = filters.filter(term => kvFormat.test(term));
  return (text: string, conditions?: KvConditions) => {
    const clean = normalize(text.replace(/https?:\/\/\S+|\b(?=[a-f\d]*[a-f])[a-f\d]{7,64}\b/gi, " "));
    const merged = clean.replace(/\s+/g, "");
    return (conditions ? filters : terms).every(term => {
      if (conditions) {
        // The experiment collection is scoped to KV cache. A standalone KV
        // qualifier must not require the two letters to occur in the excerpt.
        if (term === "kv" || term === "kv缓存" || term === "缓存") return true;
        const length = /^(输入|输出)(\d+k?)$/.exec(term);
        if (length) return (length[1] === "输入" ? conditions.inputs : conditions.outputs)?.includes(length[2]);
        const count = /^(并发上限|在途)(\d+(?:\.\d+)?)$/.exec(term);
        if (count) return (count[1] === "在途" ? conditions.inFlight : conditions.limits)?.includes(Number(count[2]));
        const prefix = /^(共享前缀|前缀(?:缓存)?)(\d+(?:\.\d+)?)%$/.exec(term);
        if (prefix) return (prefix[1] === "共享前缀" ? conditions.sharedPrefixPercent : conditions.prefixCachePercent) === Number(prefix[2]);
        if (/^\d+卡$/.test(term)) return conditions.deviceCount === Number(term.slice(0, -1));
        if (/^\d+请求$/.test(term)) {
          const scope = conditions.requestScope;
          return conditions.requests === Number(term.slice(0, -2))
            && (!scope || !formats.length || formats.some(format => scope.formats.includes(format)));
        }
        const score = /^(?:(bf16|int8):)?(\d+\/\d+)$/.exec(term);
        if (score) return score[1] ? conditions.scores?.[score[1]] === score[2]
          : clean.match(/\b\d+\/\d+\b/g)?.includes(term);
        if (/^\d+题$/.test(term)) return conditions.questions === Number(term.slice(0, -1));
        if (/^\d+k?$/.test(term) && (conditions.inputs?.includes(term) || conditions.outputs?.includes(term)
          || conditions.estimatedLengths?.includes(term) || conditions.questions === Number(term))) return true;
      }
      // A comparison in the text may name another device.
      if (conditions && /^(?:h100|b200|a100|a[235]|b70|910b2|a6000|nvidia|intel|昇腾|ascend)$/.test(term)) {
        return normalize(conditions.platform ?? "").split(/\s+/).includes(term === "ascend" ? "昇腾" : term);
      }
      // A3B is a model suffix, not the Ascend A3 platform.
      if (/^a[235]$/.test(term)) return clean.match(/\ba[235]\b/g)?.includes(term);
      if (conditions && ["ttft", "tpot", "itl", "p99"].includes(term)) return conditions.metrics?.includes(term) ?? false;
      if (conditions?.metrics?.includes(term)) return true;
      const concurrency = /^并发(\d+)$/.exec(term);
      if (concurrency) {
        return conditions ? conditions.concurrency === Number(concurrency[1])
          : clean.match(/并发\d+/g)?.includes(term);
      }
      if (kvFormat.test(term)) {
        return conditions ? conditions.formats.includes(term)
          : clean.match(/(?:mxfp8|nvfp4|int[2348]|bf16|fp16|fp[48]|c8)(?!\d)/g)?.includes(term);
      }
      if (/^\d+k$/.test(term)) {
        return !conditions && clean.match(/\d+k\b/g)?.includes(term);
      }
      if (/^[+-]?\d+(?:\.\d+)?%$/.test(term)) {
        // "0%" must not match 90%, 0.9% or 72.0%. Retain an explicitly requested sign.
        if (conditions && [conditions.prefixCachePercent, conditions.sharedPrefixPercent].some(n => n + "%" === term)) return true;
        const values = clean.match(/[+-]?\d+(?:\.\d+)?%/g);
        return values?.some(value => value === term || value.replace(/^[+-]/, "") === term);
      }
      if (/^\d+位$/.test(term)) return clean.match(/\d+位/g)?.includes(term);
      if (/^\d+$/.test(term)) {
        return clean.match(/\b\d+\b/g)?.includes(term);
      }
      return merged.includes(term);
    });
  };
}
