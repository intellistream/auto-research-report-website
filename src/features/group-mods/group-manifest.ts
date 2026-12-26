import { useJson } from "../../pages/report-preview-data";
import { publicJson, publicResource } from "../reader/public-resource";
import { validateIndex } from "./group-index";

export const groupAsset = (file: string) => import.meta.env.BASE_URL + "group-research/" + file;

function readIndex(_key: string, signal: AbortSignal) {
  const url = groupAsset("index.json");
  // Share simultaneous requests only. A withdrawal must take effect before
  // any cached historical bundle is exposed to a new reader.
  return publicResource(url, signal, async worker => {
    const data = await publicJson(url, worker, "no-cache");
    validateIndex(data);
    return data;
  }, 0);
}

export function useGroupIndex(requested?: string | null) {
  return useJson(groupAsset("index.json") + "#" + (requested ?? ""), { load: readIndex }) ?? { data: undefined, error: undefined };
}
