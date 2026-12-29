import { AgentApiError, type NotesClientLike, type PrivateNoteItem } from "./workbench-agent-contracts";

export type JudgmentNote = Extract<PrivateNoteItem, { operation: "upsert" }>;
export async function readJudgmentNotes(api: Pick<NotesClientLike, "listItems">, projectId: string, signal: AbortSignal, requiredId?: string): Promise<JudgmentNote[]> {
  const notes: JudgmentNote[] = [], seen = new Set<string>(), cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await api.listItems({ projectId, limit: 100, cursor }, signal);
    if (!Array.isArray(page.items) || typeof page.hasMore !== "boolean" || (page.hasMore
      ? typeof page.nextCursor !== "string" || !page.nextCursor || cursors.has(page.nextCursor) : page.nextCursor !== null))
      throw new Error("Incomplete project notes");
    for (const note of page.items) {
      if (note.operation !== "upsert") continue;
      if (note.projectId !== projectId || note.visibility !== "private" || typeof note.noteId !== "string"
        || !note.noteId || !Number.isSafeInteger(note.version) || note.version < 1 || seen.has(note.noteId)
        || typeof note.noteMarkdown !== "string" || typeof note.highlightText !== "string" || !note.target || typeof note.target !== "object") throw new Error("Invalid project note");
      seen.add(note.noteId);
      if (!note.sourceDeleted && !note.sourceUnavailable && (!note.sourceState || note.sourceState === "available")) notes.push(note);
    }
    cursor = page.hasMore ? page.nextCursor! : undefined;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (requiredId && !notes.some(note => note.noteId === requiredId)) throw new AgentApiError("Linked note unavailable", "not_found", 404);
  return notes;
}
