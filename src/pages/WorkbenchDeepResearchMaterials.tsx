import { useEffect, useRef, useState } from "react";
import type { ResearchCard, StructuredReferenceChip } from "./workbench-agent-contracts";
import type { MaterialManifestView, MaterialReceipt, MaterialSelection } from "./workbench-research-contracts";
import { deepMaterialError, deepMaterialKey, manifestChoices, materialRange,
  type DeepMaterialChoice, type DeepMaterialsClient, type DeepMaterialsState } from "./workbench-deep-materials";
import "./workbench-deep-materials.css";
import { privateReceiptReasons } from "./workbench-private-research";

export function deepReceiptLabel(item: MaterialSelection, receipt?: MaterialReceipt): string {
  if (!receipt) return "尚无发送回执";
  if (receipt.status === "consumed") return item.selected && receipt.evidenceId === item.evidenceId && item.textDigest
    && receipt.consumedDigest === item.textDigest && receipt.consumerStage === "private_synthesis" ? "已消费（摘要一致）" : "消费尚未核实";
  return ({ not_sent: "未发送", received: "已接收，尚无消费回执", excluded: "已排除", failed: "处理失败，发送情况未核实" } as const)[receipt.status];
}
export function ReceiptList({ view }: { view: MaterialManifestView }) {
  if (!view.manifest) return <p role="status">材料已失效，无法显示当前回执。</p>;
  return <details open><summary>清单版本 {view.revision} · 发送与消费回执</summary>
    <ul>{view.manifest.materials.map(item => {
      const receipt = view.receipts.find(entry => entry.evidenceId === item.evidenceId);
      return <li key={deepMaterialKey(item)}>{item.evidenceId}{item.sourceKey.startsWith("local_file:") && ` · 文件 ${item.sourceKey.slice(11)}`} · {item.pinnedRevision} · {materialRange(item.locator)}
        {item.textBytes != null && ` · ${item.textBytes} 字节`} · {deepReceiptLabel(item, receipt)}
        {receipt?.reason && Object.hasOwn(privateReceiptReasons, receipt.reason) && ` · ${privateReceiptReasons[receipt.reason]}`}</li>;
    })}</ul>
  </details>;
}
export function DeepResearchMaterialReceipts({ client, card }: { client: DeepMaterialsClient; card: ResearchCard }) {
  const [view, setView] = useState<MaterialManifestView>(), [failed, setFailed] = useState(false), [revision, setRevision] = useState(0);
  const identity = `${card.callId}:${card.manifestId}:${card.manifestDigest}`;
  const [loaded, setLoaded] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setView(undefined); setFailed(false); setLoaded("");
    if (card.manifestId) void client.get(card.manifestId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result.projectId !== card.projectId || result.sessionId !== card.sessionId || result.revision !== card.manifestRevision
        || result.manifest && (result.manifest.digest !== card.manifestDigest || result.manifest.mode !== "deep_research")) throw new Error("Invalid receipt scope");
      setView(result); setLoaded(identity);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [client, identity, revision]);
  return <section className="wb-deep-materials" aria-label="深研材料回执">
    {loaded === identity && view ? <ReceiptList view={view} /> : <p role="status">{failed ? "材料回执读取未完成。" : "正在核对材料回执…"}</p>}
    <button type="button" onClick={() => setRevision(value => value + 1)}>刷新材料回执</button>
  </section>;
}
export default function WorkbenchDeepResearchMaterials({ client, projectId, sessionId, references, card, disabled, onChange }: {
  client: DeepMaterialsClient; projectId: string; sessionId?: string; references: StructuredReferenceChip[];
  card?: ResearchCard; disabled?: boolean; onChange: (state: DeepMaterialsState) => void;
}) {
  const [choices, setChoices] = useState<DeepMaterialChoice[]>([]);
  const [view, setView] = useState<MaterialManifestView>();
  const [loading, setLoading] = useState(true), [error, setError] = useState("");
  const [dirty, setDirty] = useState(false), [revision, setRevision] = useState(0);
  const latest = useRef(onChange); latest.current = onChange;
  const referencesKey = JSON.stringify(references);
  const identity = JSON.stringify([projectId, sessionId, card?.callId, card?.manifestId, card?.manifestRevision, card?.manifestDigest, !!card?.rebuildRequired, referencesKey]);
  const editScope = JSON.stringify([projectId, sessionId, card?.callId ?? null]);
  const edits = useRef({ scope: editScope, values: new Map<string, boolean>(), known: new Set<string>() });
  if (edits.current.scope !== editScope) edits.current = { scope: editScope, values: new Map(), known: new Set() };
  const loaded = useRef("");
  useEffect(() => {
    const controller = new AbortController();
    const localEdits = edits.current;
    setLoading(true); setError(""); setView(undefined); setChoices([]); setDirty(localEdits.values.size > 0); loaded.current = "";
    latest.current({ choices: [], ready: false, dirty: localEdits.values.size > 0 });
    void (async () => {
      try {
        const bound = card?.manifestId ? await client.get(card.manifestId, controller.signal) : undefined;
        if (bound && (bound.projectId !== projectId || bound.sessionId !== sessionId)) throw new Error("Invalid bound material scope");
        if (bound?.manifest && bound.manifest.mode !== "deep_research") throw new Error("Invalid bound material mode");
        const stale = !!bound && (!bound.manifest || bound.revision !== card?.manifestRevision
          || bound.manifest.digest !== card?.manifestDigest || bound.manifest.query !== card?.query || bound.manifest.days !== card?.days || !!card?.rebuildRequired);
        const candidates = await client.load(projectId, sessionId, JSON.parse(referencesKey), controller.signal);
        if (controller.signal.aborted || edits.current !== localEdits) return;
        const fixed = bound ? manifestChoices(bound) : [];
        const current = new Map(candidates.map(item => [deepMaterialKey(item.selection), item]));
        const restored = fixed.map(item => {
          const candidate = current.get(deepMaterialKey(item.selection));
          return { ...item, label: candidate?.label || item.label, fullText: candidate?.fullText,
            unavailable: item.selection.kind === "author_fact" && !candidate?.fullText };
        });
        const keys = new Set(fixed.map(item => deepMaterialKey(item.selection)));
        // A changed source invalidates positive consent. Local exclusions remain
        // in force, and no old source text is kept in this edit overlay.
        if (stale) for (const key of localEdits.values.keys()) localEdits.values.set(key, false);
        const fresh = [...restored, ...candidates.filter(item => !keys.has(deepMaterialKey(item.selection))).map(item =>
          bound ? { ...item, selection: { ...item.selection, selected: false } } : item)];
        const hasLocalEdits = localEdits.values.size > 0;
        if (!hasLocalEdits) localEdits.known = new Set(fresh.map(item => item.editKey ?? deepMaterialKey(item.selection)));
        setChoices(fresh.map(item => {
          const key = item.editKey ?? deepMaterialKey(item.selection);
          const selected = localEdits.values.get(key) ?? (hasLocalEdits && !localEdits.known.has(key) ? false : undefined);
          return selected === undefined ? item : { ...item, recordExclusion: !selected && localEdits.values.has(key), selection: { ...item.selection, selected,
            ...(item.selection.kind === "author_fact" ? { confirmAuthor: selected } : {}) } };
        }));
        setView(bound); setDirty(stale || localEdits.values.size > 0); loaded.current = identity; setLoading(false);
      } catch (failure) {
        if (!controller.signal.aborted) { setLoading(false); setError(deepMaterialError(failure)); }
      }
    })();
    return () => controller.abort();
  }, [client, identity, revision]);
  const valid = loaded.current === identity && !loading && !error;
  useEffect(() => { latest.current({ choices, ready: !!valid, dirty, projectId, sessionId, manifestId: card?.manifestId,
    manifestRevision: card?.manifestRevision, manifestDigest: card?.manifestDigest }); },
  [choices, valid, dirty, projectId, sessionId, card?.manifestId, card?.manifestRevision, card?.manifestDigest]);
  function toggle(index: number, selected: boolean) {
    if (edits.current.scope !== editScope || loaded.current !== identity) return;
    const item = choices[index];
    edits.current.values.set(item.editKey ?? deepMaterialKey(item.selection), selected);
    setChoices(items => items.map((item, i) => i !== index ? item : { ...item, recordExclusion: !selected, selection: {
      ...item.selection, selected, ...(item.selection.kind === "author_fact" ? { confirmAuthor: selected } : {}),
    } }));
    setDirty(true);
  }
  return <section className="wb-deep-materials" aria-label="深研材料清单" aria-busy={loading}>
    {loading && <p role="status">正在核对材料版本…</p>}
    {error && <p role="alert">{error}<button type="button" disabled={disabled} onClick={() => setRevision(value => value + 1)}>重新读取材料</button></p>}
    {card?.rebuildRequired && <p role="alert">材料版本或权限已变化，请重建清单和确认卡。</p>}
    {!loading && !error && loaded.current === identity && <>
      <button type="button" disabled={disabled} onClick={() => setRevision(value => value + 1)}>重新读取材料</button>
      {edits.current.values.size > 0 && <>
        <p role="status">本地选择尚未保存，请生成新的确认卡；重新读取会保留这些修改。</p>
        <button type="button" disabled={disabled} onClick={() => { edits.current.values.clear(); setRevision(value => value + 1); }}>
          {card?.manifestId ? "放弃本地修改并恢复已绑定选择" : "放弃本地修改并重新读取"}</button>
      </>}
      <p>选中仅代表本次授权。私有材料是否发送、是否消费，以逐项回执为准。</p>
      {(["文件与项目证据", "项目笔记", "作者陈述"] as const).map((label, group) => {
        const entries = choices.map((item, index) => ({ item, index })).filter(({ item }) =>
          (item.selection.kind === "project_note" ? 1 : item.selection.kind === "author_fact" ? 2 : 0) === group);
        return entries.length > 0 && <fieldset key={label} disabled={disabled}><legend>{label}</legend>{entries.map(({ item, index }) =>
          <div key={deepMaterialKey(item.selection)}><label className="wb-deep-material-choice">
            <input type="checkbox" checked={item.selection.selected !== false} onChange={event => toggle(index, event.target.checked)} />
            <span><strong>{group === 2 ? "确认整条原消息为我的陈述：" : ""}{item.label}</strong>
              <small>{item.selection.evidenceId} · 版本 {item.selection.pinnedRevision} · {item.range}</small>
              {item.unavailable && <small role="status">{group === 2
                ? "原消息全文暂不可核对；请先在对话中加载该原消息，再重新读取材料。"
                : "未入清单：尚未入库或固定版本不可用，请重新选择后核对。"}</small>}
              <small>{item.selection.selected !== false ? "本次选择" : item.file ? "本次不使用，不写入项目证据" : "本次不使用"}</small></span>
          </label>{group === 2 && item.fullText && <details className="wb-deep-author-text"><summary>核对完整原消息（授权范围为整条消息）</summary>
            <pre tabIndex={0} aria-label="作者原消息全文">{item.fullText}</pre></details>}</div>)}</fieldset>;
      })}
      {!choices.length && <p>未选择材料，仅按研究问题检索公开资料。</p>}
      <p>助手回答与未完成草稿不作为作者事实。最多 16 项私有材料，每项 12,000 字节，合计 24,000 字节。</p>
      {(choices.some(item => item.file && item.selection.selected !== false) || view?.manifest?.materials.some(item => item.sourceKey.startsWith("local_file:")))
        && <p>生成确认卡会将所选未固定文件加入项目证据。取消只取消研究卡，固定证据仍保留，可在项目资料中单独管理。</p>}
      {view && <ReceiptList view={view} />}
    </>}
  </section>;
}
