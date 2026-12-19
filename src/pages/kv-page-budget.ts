// A worked single-layer example. The byte count follows AttentionSpec at
// vLLM 32aef443 (per-token-head KV, FP32 scales). Alignment is user-supplied.
export const blockChoices = [16, 64, 128] as const;
export const alignChoices = [0, 16, 64] as const;
export const pageSource = "https://github.com/vllm-project/vllm/blob/32aef4438822f90310d2a709b71192f30da2fea8/vllm/v1/kv_cache_interface.py#L185-L220";

export function pageBudget(tokens: number, block: number, alignKiB: number) {
  const elements = 2 * 8 * 128; // K and V, eight KV heads, head dimension 128
  const scales = 2 * 8 * 4;
  const pages = Math.ceil(tokens / block);
  const empty = pages * block - tokens;
  const alignment = alignKiB * 1024 || 1;
  const align = (bytes: number) => Math.ceil(bytes / alignment) * alignment;
  const pageBytes = block * (elements + scales);
  const int8 = align(pageBytes) * pages;
  return {
    pages, empty, int8,
    bf16: align(block * elements * 2) * pages,
    data: tokens * elements,
    vacancies: empty * elements,
    metadata: pages * block * scales,
    padding: (align(pageBytes) - pageBytes) * pages,
    nextPage: pages * block + 1,
  };
}
