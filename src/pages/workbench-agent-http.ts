import { abortable, abortError, sleepWithAbort } from "../abort";
import { fetchRead, RequestGroup } from "./workbench-requests";
import { WorkbenchApi } from "./workbench-api";
import { AgentApiError, agentTurnErrorMessage, projectAgentDiagnostics, createAgentAuthProvider, isAgentAbortError, type AgentClientAuthProvider } from "./workbench-agent-contracts";

export interface AgentClientOptions {
  fetchImpl?: typeof fetch; onAuthLost?: (error: AgentApiError) => void;
  errorBodyTimeoutMs?: number;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  xhrFactory?: () => XMLHttpRequest;
}
export function browserExplicitlyOffline(): boolean {
  try { return typeof navigator !== "undefined" && navigator.onLine === false; }
  catch { return false; }
}
export function agentPathId(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,199}$/.test(value)) {
    throw new AgentApiError("Invalid resource identifier.", "invalid_request", 400, { dispatched: false });
  }
  return encodeURIComponent(value);
}
export function agentIdempotencyKey(value: string): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,128}$/.test(value)) {
    throw new AgentApiError("Invalid idempotency key.", "invalid_request", 400, { dispatched: false });
  }
  return value;
}
export function agentQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null) query.set(key, String(value));
  return query.size ? `?${query}` : "";
}
export function agentObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
export function resolveAgentAuth(auth: WorkbenchApi | AgentClientAuthProvider): AgentClientAuthProvider {
  return auth instanceof WorkbenchApi ? createAgentAuthProvider(auth) : auth;
}
/** Decode either backend error envelope without losing status or diagnostic IDs. */
export function parseAgentApiError(response: Response, body: unknown, options: { dispatched?: boolean; write?: boolean } = {}): AgentApiError {
  const envelope = agentObject(body) ? body : {};
  const detail = agentObject(envelope.error) ? envelope.error : agentObject(envelope.detail) ? envelope.detail : {};
  const diagnostics = projectAgentDiagnostics({ code: detail.code, turnId: detail.turnId, traceId: detail.traceId ?? response.headers.get("X-Trace-ID") },
    response.status === 401 ? "unauthenticated" : response.status === 403 ? "forbidden" : "request_failed");
  const { code } = diagnostics;
  const safeDetail: Record<string, unknown> = { ...detail, code };
  delete safeDetail.traceId;
  delete safeDetail.turnId;
  if (diagnostics.traceId) safeDetail.traceId = diagnostics.traceId;
  if (diagnostics.turnId) safeDetail.turnId = diagnostics.turnId;
  const retryHeader = response.headers.get("Retry-After");
  let retryAfterSeconds = typeof detail.retryAfterSeconds === "number" ? detail.retryAfterSeconds : undefined;
  if (retryHeader !== null) {
    const seconds = /^\d+(?:\.\d+)?$/.test(retryHeader.trim()) ? Number(retryHeader) : (Date.parse(retryHeader) - Date.now()) / 1000;
    if (Number.isFinite(seconds)) retryAfterSeconds = Math.max(0, Math.ceil(seconds));
  }
  if (retryAfterSeconds !== undefined && (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds < 0)) retryAfterSeconds = undefined;
  return new AgentApiError(["local_file_context_too_large", "usage_pending", "public_source_disabled"].includes(code) ? agentTurnErrorMessage(code) : typeof detail.message === "string" ? detail.message : "The request could not be completed.", code, response.status, {
    ...options, retryAfterSeconds,
    retryable: typeof detail.retryable === "boolean" ? detail.retryable : undefined,
    requestId: typeof detail.requestId === "string" ? detail.requestId : response.headers.get("X-Request-ID") ?? undefined,
    traceId: diagnostics.traceId,
    turnId: diagnostics.turnId,
    details: safeDetail,
  });
}

/** Error bodies are optional diagnostics; an auth failure must always finish. */
export async function readAgentAuthErrorBody(response: Response, signal: AbortSignal, options: AgentClientOptions): Promise<{ body?: unknown; timedOut: boolean }> {
  const timer = new AbortController();
  const abortTimer = () => timer.abort();
  signal.addEventListener("abort", abortTimer, { once: true });
  const milliseconds = Number.isFinite(options.errorBodyTimeoutMs)
    ? Math.max(0, options.errorBodyTimeoutMs!) : 1000;
  const sleep = options.sleep ?? sleepWithAbort;
  try {
    return await abortable(Promise.race([
      response.json().then(body => ({ body, timedOut: false }), () => ({ timedOut: false })),
      sleep(milliseconds, timer.signal).then(() => ({ timedOut: true })),
    ]), signal);
  } finally {
    timer.abort();
    signal.removeEventListener("abort", abortTimer);
    // Fetch abort closes a locked JSON reader; cancel also covers unlocked bodies.
    if (response.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
  }
}

interface RequestOptions<T> {
  readOnly?: boolean; timeoutMs?: number;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; signal?: AbortSignal;
  idempotencyKey?: string; headers?: Record<string, string>; parse?: (value: unknown) => T;
  rawBody?: Blob; responseType?: "blob" | "none" | "nullable-json"; priority?: "auto" | "low"; onUploadProgress?: (loaded: number, total: number) => void;
}

// A document can start loading under a different cookie from the one used
// by the session provider. Never decode a speculative response until paired.
async function workspaceResponse(take: NonNullable<Window["readerWorkspace"]>, binding: string | undefined, signal: AbortSignal, fresh: () => Promise<Response>) {
  try {
    const response = await take(signal);
    if (response.ok && binding && binding === response.headers.get("X-Workspace-Binding")) return response;
    void response.body?.cancel().catch(() => undefined);
  } catch { /* Speculation is optional. Retry through the guarded read path. */ }
  return fresh();
}

/** Shared in-memory transport for the three private SDKs. It never retries writes. */
export class AgentHttpClient {
  protected readonly auth: AgentClientAuthProvider;
  protected readonly fetchImpl: typeof fetch;
  private readonly requests: RequestGroup;
  private generation = 0;
  constructor(auth: WorkbenchApi | AgentClientAuthProvider, private readonly options: AgentClientOptions = {}) {
    this.auth = resolveAgentAuth(auth);
    this.requests = new RequestGroup(this.auth.requestVersion);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }
  cancelPending(): void {
    this.generation++;
    this.requests.cancel();
  }
  clear(): void { this.cancelPending(); }
  /** Start a fresh snapshot without interrupting other views or pending writes. */
  beginRefresh(): void { this.requests.version.revision++; }
  private uploadRequest(path: string, init: RequestInit, progress: (loaded: number, total: number) => void): Promise<Response> {
    return new Promise((resolve, reject) => {
      const xhr = this.options.xhrFactory?.() ?? new XMLHttpRequest(), signal = init.signal;
      const abort = () => { xhr.abort(); reject(abortError()); };
      const cleanup = () => signal?.removeEventListener("abort", abort);
      xhr.open(init.method || "POST", path); xhr.withCredentials = true; xhr.responseType = "arraybuffer";
      for (const [key, value] of Object.entries(init.headers || {})) xhr.setRequestHeader(key, String(value));
      xhr.upload.onprogress = event => { if (!signal?.aborted) progress(event.loaded, event.lengthComputable ? event.total : (init.body as Blob).size); };
      xhr.onerror = () => { cleanup(); reject(new TypeError("Upload connection failed")); };
      xhr.onabort = () => { cleanup(); reject(abortError()); };
      xhr.onload = () => {
        cleanup();
        // XHR follows redirects; reject a redirected upload instead of accepting an HTML login page.
        if (xhr.responseURL && xhr.responseURL !== new URL(path, location.origin).href) { reject(new TypeError("Upload redirected")); return; }
        resolve(new Response(xhr.response, { status: xhr.status, headers: Object.fromEntries(xhr.getAllResponseHeaders().trim().split(/[\r\n]+/).filter(Boolean).map(line => {
          const colon = line.indexOf(":"); return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
        })) }));
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort(); else xhr.send(init.body as Blob);
    });
  }

  protected async request<T>(path: string, options: RequestOptions<T> = {}): Promise<T> {
    if (!/^\/api\/(?:agent\/|notes\/|admin\/local-files\/)/.test(path) || /[\u0000-\u001f\u007f\\#]/.test(path)) {
      throw new AgentApiError("Invalid request path.", "invalid_request", 400, { dispatched: false });
    }
    const method = options.method ?? "GET", csrfRequired = method !== "GET" && method !== "HEAD", write = csrfRequired && !options.readOnly;
    const generation = this.generation, epoch = this.auth.currentAuthEpoch?.(), csrf = this.auth.getCsrfToken();
    const current = () => generation === this.generation && epoch === this.auth.currentAuthEpoch?.()
      && csrf === this.auth.getCsrfToken();
    const pending = this.auth.pendingSessionCheck?.();
    const share = method === "GET" && !pending && !options.headers && !options.idempotencyKey &&
      options.body === undefined && options.rawBody === undefined && !options.responseType;
    const timeoutMs = options.timeoutMs ?? (options.rawBody ? 120_000
      : options.responseType === "blob" ? 60_000 : write ? 30_000 : 15_000);
    return this.requests.run({
      signal: options.signal, write, timeoutMs, current,
      readKey: share ? timeoutMs + ":" + path : undefined,
    }, async life => {
      const check = () => {
        if (life.signal.aborted || !current()) { life.abort(); throw abortError(); }
      };
      let dispatched = false;
      try {
        check();
        if (csrfRequired && !csrf) throw new AgentApiError("Authentication is required.", "unauthenticated", 401, { dispatched: false, write });
        const headers: Record<string, string> = { Accept: "application/json", ...options.headers };
        const binding = this.auth.getReadBinding?.();
        if (csrfRequired) headers["X-CSRF-Token"] = csrf;
        else if (binding) headers["X-Workspace-Binding"] = binding;
        if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = agentIdempotencyKey(options.idempotencyKey);
        let body: string | Blob | undefined = options.rawBody;
        if (options.body !== undefined) {
          try { body = JSON.stringify(options.body); }
          catch { throw new AgentApiError("Invalid request body.", "invalid_request", 400, { dispatched: false, write }); }
          headers["Content-Type"] = "application/json";
        }
        check();
        if (pending) {
          const confirmed = await abortable(pending, life.signal);
          check();
          if (!confirmed) throw new AgentApiError("登录状态已变化，请确认后重试。", "session_changed", 0, { dispatched: false, write });
        }
        if (method === "POST" && /^\/api\/agent\/(?:sessions\/[^/]+\/)?(?:turns|turn-receipt(?:\/void)?)$/.test(path) && browserExplicitlyOffline())
          throw new AgentApiError("当前处于离线状态，请恢复网络后重试。", "offline", 0, { dispatched: false, write });
        dispatched = true;
        const init = { method, headers, body, signal: life.signal, credentials: "include" as const, cache: "no-store" as const, redirect: "error" as const, ...(options.priority ? { priority: options.priority } : {}) };
        const send = () => {
          check();
          return options.onUploadProgress && options.rawBody
            ? this.uploadRequest(path, init, (loaded, total) => {
              life.refresh();
              options.onUploadProgress!(loaded, total);
            }) : this.fetchImpl(path, init);
        };
        const preload = !this.options.fetchImpl && typeof window !== "undefined" &&
          (path === "/api/agent/workspace" && (method === "GET" || (method === "POST" && options.readOnly))
            && window.readerWorkspace?.body === body ? window.readerWorkspace :
            method === "GET" && window.readerConversation?.path === path ? window.readerConversation : undefined);
        const fresh = () => share && (path === "/api/agent/workspace" || path.startsWith("/api/agent/sessions"))
          ? fetchRead(send, life.signal) : abortable(send(), life.signal);
        const response = preload
          ? await abortable(workspaceResponse(preload, binding, life.signal, fresh), life.signal)
          : await fresh();
        check();
        if (response.status === 204) return undefined as T;
        if (response.status === 401 || response.status === 403) {
          const { body, timedOut } = await readAgentAuthErrorBody(response, life.signal, this.options);
          check();
          const error = parseAgentApiError(response, body, { dispatched, write });
          // A completed Viewer denial retains its existing contract. An unclosed
          // auth response cannot keep private state and an open request alive.
          throw timedOut ? new AgentApiError(error.message, error.code, error.status, { ...error, authLost: true }) : error;
        }
        if (response.ok && options.responseType === "none") return undefined as T;
        if (response.ok && options.responseType === "blob") {
          const blob = await abortable(response.blob(), life.signal); check(); return blob as T;
        }
        let data: unknown;
        try { data = await abortable(response.json(), life.signal); }
        catch {
          check();
          if (!response.ok) throw parseAgentApiError(response, undefined, { dispatched, write });
          throw new AgentApiError("Invalid server response.", "invalid_response", response.status, { dispatched, write });
        }
        check();
        if (!response.ok) throw parseAgentApiError(response, data, { dispatched, write });
        try {
          if (!agentObject(data) && !(options.responseType === "nullable-json" && data === null)) throw new Error("Expected object");
          return options.parse ? options.parse(data) : data as T;
        } catch (cause) {
          if (cause instanceof AgentApiError) throw cause;
          throw new AgentApiError("Invalid server response.", "invalid_response", response.status, { dispatched, write });
        }
      } catch (failure) {
        if (life.timedOut && current()) throw new AgentApiError("Request timed out.", "network_error", 0, { dispatched, write });
        check();
        if (isAgentAbortError(failure)) throw failure;
        const error = failure instanceof AgentApiError ? failure
          : new AgentApiError("Unable to reach the server.", "network_error", 0, { dispatched, write });
        if (error.authLost) {
          this.cancelPending();
          try { this.auth.onAuthLost?.(error); }
          finally { if (this.options.onAuthLost !== this.auth.onAuthLost) this.options.onAuthLost?.(error); }
        }
        throw error;
      }
    });
  }
}
