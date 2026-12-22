interface Window {
  readerSession?: (signal: AbortSignal) => Promise<Response>;
}
