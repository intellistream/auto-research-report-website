interface Window {
  readerSession?: (signal: AbortSignal) => Promise<Response>;
  readerWorkspace?: (signal: AbortSignal) => Promise<Response>;
}
