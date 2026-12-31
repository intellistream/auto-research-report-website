import { BookOpen, GitPullRequest, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PublicCardEvidence } from "../features/reader/public-card-evidence";
import { canPinPublicCard, searchPublicCards } from "../features/reader/public-card-evidence";
import { loadPublicCardCatalog, preparePublicEvidence, type PublicCardCatalog } from "./public-project-evidence";
import type { AddProjectEvidence } from "./workbench-project-evidence-api";

type Props = { disabled: boolean; onAdd: (input: AddProjectEvidence) => Promise<unknown> };

function cardKindLabel(card: PublicCardEvidence) {
  const { arxivId, version, prKey } = card.paperIdentity;
  if (prKey) return `工程 PR · ${prKey}`;
  if (arxivId) return version === null ? `论文 · arXiv:${arxivId} · 版本未固定` : `论文 · arXiv:${arxivId}v${version}`;
  return "论文 · 版本未知";
}

export default function WorkbenchPublicCardPicker({ disabled, onAdd }: Props) {
  const [catalog, setCatalog] = useState<PublicCardCatalog>();
  const [loading, setLoading] = useState(true), [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0), [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false), [status, setStatus] = useState(""), [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setLoadError("");
    loadPublicCardCatalog(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setCatalog(value); setSelected([]); setLoading(false);
    }, failure => {
      if (controller.signal.aborted) return;
      setCatalog(undefined); setLoading(false);
      setLoadError(failure instanceof Error && failure.message ? failure.message : "公开论文目录暂不可用");
    });
    return () => controller.abort();
  }, [reload]);
  useEffect(() => () => { request.current?.abort(); }, []);
  const cards = catalog?.cards;
  const visible = useMemo(() => searchPublicCards(cards ?? [], query), [cards, query]);
  function toggle(sourceKey: string) {
    if (disabled || busy) return;
    setSelected(previous => previous.includes(sourceKey) ? previous.filter(key => key !== sourceKey) : [...previous, sourceKey]);
    setStatus(""); setError("");
  }
  async function addSelected() {
    if (disabled || busy || !catalog) return;
    const chosen = catalog.cards.filter(card => selected.includes(card.sourceKey) && canPinPublicCard(card));
    if (!chosen.length) return;
    const controller = new AbortController();
    request.current?.abort(); request.current = controller;
    setBusy(true); setStatus(""); setError("");
    const remaining = new Set(selected);
    let completed = 0;
    try {
      for (const card of chosen) {
        if (controller.signal.aborted) return;
        try {
          const prepared = await preparePublicEvidence({ kind: "topic", card }, controller.signal);
          if (controller.signal.aborted) return;
          await onAdd(prepared.input);
          if (controller.signal.aborted) return;
          completed++; remaining.delete(card.sourceKey); setSelected([...remaining]);
        } catch (failure) {
          if (controller.signal.aborted) return;
          const message = failure instanceof Error && failure.message ? failure.message : "加入未完成，请重试。";
          setError(completed ? `已加入 ${completed} 项；「${card.title}」未加入：${message}` : `加入未完成：${message}`);
          return;
        }
      }
      if (!controller.signal.aborted && completed) setStatus(`已加入 ${completed} 项，版本已固定`);
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const addable = catalog?.cards.filter(card => selected.includes(card.sourceKey) && canPinPublicCard(card)) ?? [];
  return <div className="wb-public-card-picker" role="group" aria-label="公开论文与 PR 卡">
    <label className="wb-public-card-search">
      <Search size={15} aria-hidden="true" />
      <input type="search" aria-label="搜索公开论文或 PR 卡" placeholder="标题、arXiv 编号或 PR 编号"
        value={query} disabled={disabled || busy} onChange={event => setQuery(event.target.value)} />
    </label>
    {loading && <p role="status">正在读取公开论文…</p>}
    {loadError && <p role="alert">{loadError} <button type="button" disabled={loading} onClick={() => setReload(value => value + 1)}>重新读取</button></p>}
    {!loading && !loadError && <>
      <p className="wb-public-card-count" role="status">{visible.length} 项</p>
      {visible.length > 0 ? <ul className="wb-public-card-list">{visible.map(card => {
        const key = card.sourceKey, fixed = canPinPublicCard(card), label = cardKindLabel(card);
        return <li key={key}><label className="wb-public-card-choice">
          <input type="checkbox" checked={selected.includes(key)} disabled={disabled || busy || !fixed}
            aria-label={`${card.title} · ${label}`} onChange={() => toggle(key)} />
          <span>{card.paperIdentity.prKey ? <GitPullRequest size={15} aria-hidden="true" /> : <BookOpen size={15} aria-hidden="true" />}
            <span className="wb-public-card-text"><strong>{card.title}</strong><small>{label}</small></span></span>
        </label></li>;
      })}</ul> : <p className="wb-materials-empty">没有匹配的公开论文卡或 PR 卡</p>}
    </>}
    <div className="wb-public-card-actions">
      <button type="button" disabled={disabled || busy || loading || !addable.length} onClick={() => void addSelected()}>
        {busy ? "正在加入…" : `加入证据${addable.length ? `（${addable.length}）` : ""}`}</button>
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  </div>;
}
