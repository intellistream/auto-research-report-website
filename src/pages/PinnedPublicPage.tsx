import { useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { PinnedSource } from "./AnalysisControls";
import LoadingSkeleton from "../shell/LoadingSkeleton";
import PublicNotesDrawer from "./PublicNotesDrawer";
import PublicContentSelection from "./PublicContentSelection";
import { base, digest, loadDocument, pointer, projection } from "./public-page-document";
import type { PublicSelection } from "./public-content-source";
import type { PageDocument } from "./public-page-dom";
import { publicPinnedBlocks } from "./public-reader-notes";
import "./content-feedback.css";

export default function PinnedPublicPage() {
  const { id } = useParams(),
    [params] = useSearchParams(),
    version = params.get("version") ?? "";
  const [noteSelection,setNoteSelection]=useState<PublicSelection|null>(null);
  const [requestedNotes,setRequestedNotes]=useState<string[]|null>(null);
  const [result, setResult] = useState<{ version: string; doc?: PageDocument }>();
  useEffect(() => {
    const c = new AbortController();
    loadDocument(version, c.signal)
      .then((doc) => {
        if (!c.signal.aborted) setResult({ version, doc });
      })
      .catch(() => {
        if (!c.signal.aborted) setResult({ version });
      });
    return () => c.abort();
  }, [version]);
  const doc = result?.version === version && result.doc?.page === id ? result.doc : undefined;
  const blocks = useMemo(() => (doc ? projection(doc) : new Map<string, string>()), [doc]);
  if (!doc) return result?.version === version
    ? <p role="status">该版本的页面原文暂不可用。</p>
    : <LoadingSkeleton label="正在读取固定版本原文…" layout="page" />;
  return (
    <PublicContentSelection source={{ kind: "page", id: doc.page, version }} blocks={blocks} onAddNote={setNoteSelection} onOpenNotes={setRequestedNotes}>
      <article className="feedback-card page-feedback-source">
        <PinnedSource version={version} back={doc.route} label="返回当前页面" />
        <h1>{doc.title}</h1>
        {publicPinnedBlocks(doc).map(({ block: b, index: i }) => (
          <div key={i}>
            {b.context && b.context !== doc.title && b.context !== doc.blocks[i - 1]?.context && <h3>{b.context}</h3>}
            {b.imageUrl && /^https?:\/\//.test(b.imageUrl) && (
              <a href={b.imageUrl} target="_blank" rel="noreferrer">
                外链图片原地址
              </a>
            )}
            {b.media && digest.test(b.media) && (
              <img
                className="feedback-figure"
                alt={b.text}
                src={base + "media/" + b.media + ".png"}
                loading="lazy"
              />
            )}
            <p data-report-pointer={pointer(i)}>{b.text}</p>
          </div>
        ))}
      </article>
      <PublicNotesDrawer source={{kind:"page",id:doc.page,version}} selection={noteSelection} onSelectionHandled={()=>setNoteSelection(null)} requestedNotes={requestedNotes} onRequestedNotesHandled={()=>setRequestedNotes(null)} />
    </PublicContentSelection>
  );
}
