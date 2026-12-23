import { useCallback } from "react";
import validate from "virtual:group-research-validator";
import { useJson } from "../../pages/report-preview-data";
import { publicResource } from "../reader/public-resource";
import type { Bundle, GroupIndex } from "./types";
import { publicUrl, snapshotRecord } from "./group-index";
import { groupAsset, useGroupIndex } from "./group-manifest";
export { validateIndex } from "./group-index";

export const canonical=(v:unknown):string=>JSON.stringify(sort(v));
function sort(v:unknown):unknown {
 if(Array.isArray(v)) return v.map(sort);
 if(v&&typeof v==="object") return Object.fromEntries(Object.keys(v).sort().map(k=>[k,sort((v as Record<string,unknown>)[k])]));
 return v;
}
export async function digest(text:string) {
 const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
 return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,"0")).join("");
}
export async function decodeBundle(text:string,index:GroupIndex,snapshotId:string):Promise<Bundle> {
 const row=snapshotRecord(index,snapshotId);
 if(!row||row.withdrawn) throw new Error(row?.withdrawn?"该历史快照因公开范围调整，已撤回正文。":"该快照不存在，请选择索引中列出的版本。");
 if(await digest(text)!==row.bundleSha256) throw new Error("快照文件校验不一致，已停止显示。");
 const bundle=JSON.parse(text) as Bundle;
 if(!validate(bundle)||bundle.payloadSha256!==row.snapshotId||await digest(canonical(bundle.payload))!==row.snapshotId) throw new Error("数据版本或内容校验不一致，已停止显示。");
 const p=bundle.payload, mods=new Set(p.mods.map(m=>m.id)),sources=new Set(p.sourceSnapshots.map(s=>s.id)),relations=new Set(p.relations.map(r=>r.id));
 if(mods.size!==p.mods.length||sources.size!==p.sourceSnapshots.length||relations.size!==p.relations.length) throw new Error("数据实体身份重复。");
 if(p.mods.some(m=>m.id!=="mod:vllm-hust:"+m.componentId||m.sourceRefs.some(r=>!sources.has(r.sourceSnapshotId)))||
 p.relations.some(r=>!mods.has(r.modId)||!sources.has(r.sourceSnapshotId)||!r.modEvidence.every(e=>sources.has(e.sourceSnapshotId)))||
 p.questions.some(q=>q.modIds.some(id=>!mods.has(id))||q.relationIds.some(id=>!relations.has(id)))||
 p.sourceSnapshots.some(s=>!publicUrl(s.url))) throw new Error("来源或实体关联不完整。");
 return bundle;
}

export function useGroupData(requested: string | null) {
  const { data: index, error: indexError } = useGroupIndex(requested);
  const snapshot = requested || index?.currentSnapshotId;
  const row = index && snapshot ? snapshotRecord(index, snapshot) : undefined;
  const path = !row?.withdrawn && row?.bundlePath && row.bundleSha256
    ? JSON.stringify([groupAsset(row.bundlePath), row.bundleSha256]) : undefined;
  const load = useCallback((key: string, signal: AbortSignal) =>
    publicResource("verified-mod:" + key, signal, async worker => {
      if (!index || !snapshot || !row?.bundlePath || row.withdrawn) throw Error("快照不可用。");
      const response = await fetch(groupAsset(row.bundlePath), { credentials: "omit", signal: worker });
      if (!response.ok) throw Error("快照加载失败（HTTP " + response.status + "）。");
      return decodeBundle(await response.text(), index, snapshot);
    }, 600_000), [index, row, snapshot]);
  const result = useJson<Bundle>(path, { load });
  const unavailable = index && !path ? row?.withdrawn
    ? "该历史快照因公开范围调整，已撤回正文。"
    : "该快照不存在，请选择有效版本。" : undefined;
  return { index, snapshot, bundle: result?.data, error: indexError ?? unavailable ?? result?.error };
}
