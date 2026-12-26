import { publicResource } from "../features/reader/public-resource";
import { byteHash, type PageDocument } from "./public-page-dom";
import { publicPinnedBlocks } from "./public-reader-notes";

export const base = import.meta.env.BASE_URL + "feedback-pages/";
export const digest = /^[a-f0-9]{64}$/;
export const pointer = (i: number) => "/blocks/" + i;
export const projection = (doc: PageDocument) => new Map(publicPinnedBlocks(doc).map(({ block, index }) => [pointer(index), block.text]));
export async function loadDocument(version: string, signal: AbortSignal) {
  if (!digest.test(version)) throw Error("原文版本无效。");
  const url = base + "documents/" + version + ".json";
  return publicResource(url, signal, async shared => {
    const response = await fetch(url, { signal: shared, credentials: "omit" });
    if (!response.ok) throw Error("该版本的原文暂不可用。");
    const bytes = await response.arrayBuffer();
    if ((await byteHash(bytes)) !== version) throw Error("该版本的原文核验失败。");
    return JSON.parse(new TextDecoder().decode(bytes)) as PageDocument;
  }, 300_000);
}
