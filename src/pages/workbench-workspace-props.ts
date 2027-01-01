import type { ComposerDraftStore } from "./workbench-composer-drafts";
export type { PendingTurnOperation } from "./workbench-composer-drafts";
import type { ReactNode } from "react";
import type { WorkbenchLocalFilesApi } from "./workbench-local-files-api";
import type { Job, Session, WorkbenchApi, WorkbenchError } from "./workbench-api";
import type { WorkbenchAgentApi } from "./workbench-agent-api";
import type { WorkbenchAgentStreamClient } from "./workbench-agent-stream";
import type { MemoryClientLike, NotesClientLike, WorkbenchMemoryPanelProps, WorkbenchMemoryProposalProps, WorkbenchReportPanelAgentProps } from "./workbench-agent-contracts";
import type { ContentFailure } from "./WorkbenchContentState";
import type { AgentSelectionDraft } from "./AgentSelectionContext";
import type { SessionValidationSnapshot } from "./WorkbenchSession";
import type { PaperGuardLoader } from "./WorkbenchPaperGuard";

export interface WorkbenchAgentReportSlotProps {
  outsideProject?: boolean;
  api: WorkbenchApi; available: boolean; job?: Job; jobId?: string; jobs: Job[]; error?: string | ContentFailure; context: string;
  deleted?: boolean; onClose: () => void; onSelect?: (jobId: string) => void; onRetry?: () => void; onCopy?: () => void;
  onSource?: () => void; sourcePending?: boolean; sourceNotice?: string; onNewQuestion?: () => void; returnLabel?: string;
  agent: WorkbenchReportPanelAgentProps;
  onFullscreen?: () => void; readerFullscreen?: boolean;
}
export interface WorkbenchAgentWorkspaceProps {
  initialQuestion?: string;
  floating?: boolean; initialSelection?: AgentSelectionDraft;
  /** Only a previously verified, unexpired login may buffer unapproved stream events. */
  routineRevalidating?: boolean; sessionValidation?: SessionValidationSnapshot;
  selectionPreviewContainer?: HTMLElement | null;
  api: WorkbenchApi; session: Session; available: boolean; researchSearch: string; onNavigate: (path: string) => void;
  onArchives: () => void; deletedReports: ReadonlySet<string>; onReportDeleted: (id: string) => void;
  composerDraftStore?: ComposerDraftStore;
  onClearMemory?: (listener: () => void) => () => void; notifyAuthRejected?: (error: WorkbenchError) => void;
  localFilesApi?: WorkbenchLocalFilesApi; agentApi?: WorkbenchAgentApi; streamClient?: WorkbenchAgentStreamClient; notesApi?: NotesClientLike; memoryApi?: MemoryClientLike;
  renderReportPanel?: (props: WorkbenchAgentReportSlotProps) => ReactNode;
  loadPaperGuard?: PaperGuardLoader;
  renderResearchMarkdown?: (markdown: string) => ReactNode;
  renderMemoryPanel?: (props: WorkbenchMemoryPanelProps) => ReactNode;
  renderMemoryProposal?: (props: WorkbenchMemoryProposalProps) => ReactNode;
}
