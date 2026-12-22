interface Window {
  readerSession?: (signal: AbortSignal) => Promise<Response>;
  readerWorkspace?: { body?: string; (signal: AbortSignal): Promise<Response> };
  readerConversation?: { path: string; (signal: AbortSignal): Promise<Response> };
}
