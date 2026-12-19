// quick-test-20261116/README.md, lines 15–28, at the revision pinned in kvAscendBenchmark.
// Retain full precision for the quotient and both counterfactuals.
function run(tokens: number, seconds: number) {
  return { tokens, seconds, rate: tokens / seconds, requestsPerSecond: 200 / seconds };
}

export const baselineRun = run(689_141, 669.6414255071431);
export const int8Run = run(705_836, 671.2478602509946);
export const breakEvenTokens = baselineRun.seconds * int8Run.rate;

export const batchCases = [
  { id: "observed", name: "实际输出", tokens: int8Run.tokens, seconds: int8Run.seconds,
    note: "INT8 多生成了 16,695 个 token。输出量增长 2.42%，超过输出速率的增幅 2.18%，整批题更晚完成。" },
  { id: "equal", name: "假设等量", tokens: baselineRun.tokens, seconds: baselineRun.tokens / int8Run.rate,
    note: "假设 INT8 只生成与默认 KV 一样多的 token，且平均速率不变。实际改变输出长度也可能改变调度和速率，需要固定每题输出长度另做实验。" },
  { id: "balance", name: "耗时持平点", tokens: breakEvenTokens, seconds: baselineRun.seconds,
    note: "用默认 KV 的整批耗时乘以 INT8 的实测速率，得到近似持平点。实际输出超过它约 " +
      Math.round(int8Run.tokens - breakEvenTokens).toLocaleString("en-US") + " 个 token。换一批请求就要重算。" },
] as const;
export type BatchCase = typeof batchCases[number]["id"];
export const batchAnchor = (id: BatchCase) => "kv-batch-" + id;
export const batchNumber = (value: number, digits = 2) =>
  value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
