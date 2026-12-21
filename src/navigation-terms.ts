// Keep source identifiers, paper titles and the historical report text intact.
const terms: Record<string, string> = {
  "投机解码": "推测解码",
  "Speculative Decoding": "推测解码",
  "PD 分离": "P/D 分离",
  "KV 缓存复用": "KV 复用",
};

export function navigationTerm(text: string) {
  return Object.hasOwn(terms, text) ? terms[text] : text;
}

export function normalizeTerms(text: string) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/投机解码|speculative[\s-]+decoding/g, "推测解码")
    .replace(/p\s*\/?\s*d\s*分离/g, "p/d 分离")
    .replace(/kv\s*(?:缓存|cache)?\s*(?:复用|reuse)/g, "kv 复用")
    .replace(/kv[\s_-]*(?:缓存|cache)/g, "kv缓存");
}

export const sources = {
  vllm: { name: "vLLM", short: "vLLM", dot: "dot-vllm", workId: "github:vllm-project/vllm" },
  ascend: { name: "vLLM Ascend", short: "Ascend", dot: "dot-ascend", workId: "github:vllm-project/vllm-ascend" },
  paper: { name: "arXiv 研究论文", short: "论文", dot: "dot-paper" },
} as const;
