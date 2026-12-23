interface Window {
  readerWorkload?: string;
  readerSession?: (signal: AbortSignal) => Promise<Response>;
  readerEnterWorkspace?: () => void;
  readerWorkspace?: { discard?: () => void; body?: string; (signal: AbortSignal): Promise<Response> };
  readerConversation?: { discard?: () => void; path: string; (signal: AbortSignal): Promise<Response> };
}
