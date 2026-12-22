/** A request belongs to one logged-in browser context. No response cache. */
export function abortError(): DOMException { return new DOMException("Aborted", "AbortError"); }

/** Fetch adapters and body readers need not settle when their signal aborts. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); reject(abortError()); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

export function sleepWithAbort(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, milliseconds);
    const abort = () => { clearTimeout(timer); cleanup(); reject(abortError()); };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** One retry for a short, explicit server backoff on interactive GETs only. */
export async function fetchRead(send: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
  const response = await abortable(send(), signal);
  if (response.status !== 429 && response.status !== 503) return response;
  const delay = response.headers.get("Retry-After");
  if (!delay || !/^[012]$/.test(delay)) return response;
  if (response.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
  await sleepWithAbort(Number(delay) * 1000 + 25 + Math.random() * 100, signal);
  return abortable(send(), signal);
}

// All clients belonging to one session advance this counter on both sides
// of a mutation. Never let a refresh join a read begun before that change.
export class RequestVersion {
  revision = 0;
  writers = 0;
}

export interface RequestLifetime {
  signal: AbortSignal;
  timedOut: boolean;
  abort(): void;
  refresh(): void;
}

interface RequestPlan {
  signal?: AbortSignal;
  timeoutMs: number;
  write?: boolean;
  independent?: boolean;
  readKey?: string;
  current?: () => boolean;
}

interface Pending<T> {
  controller: AbortController;
  result: Promise<T>;
  version: number;
  current?: () => boolean;
  readers: number;
}

/** One cancellation boundary per client, with independent read subscribers. */
export class RequestGroup {
  private readonly active = new Set<AbortController>();
  private readonly reads = new Map<string, Pending<unknown>>();
  constructor(readonly version = new RequestVersion()) {}

  cancel() {
    this.reads.clear();
    const active = [...this.active];
    this.active.clear();
    for (const controller of active) controller.abort();
  }

  run<T>(plan: RequestPlan, work: (life: RequestLifetime) => Promise<T>): Promise<T> {
    const { readKey, signal } = plan;
    if (signal?.aborted) return Promise.reject(abortError());
    if (!readKey || plan.write || this.version.writers) {
      return this.execute(new AbortController(), plan, work);
    }
    const existing = this.reads.get(readKey) as Pending<T> | undefined;
    if (existing && existing.version === this.version.revision &&
      !existing.controller.signal.aborted && existing.current?.() !== false) {
      return this.subscribe(readKey, existing, signal, true);
    }
    // Limit the lookup table. Independent reads still have their own deadline.
    if (this.reads.size >= 48) return this.execute(new AbortController(), plan, work);
    const controller = new AbortController();
    const version = this.version.revision;
    const result = this.execute(controller, { ...plan, signal: undefined }, work);
    const task = { controller, version, result, current: plan.current, readers: 0 };
    this.reads.set(readKey, task);
    const forget = () => { if (this.reads.get(readKey) === task) this.reads.delete(readKey); };
    result.then(forget, forget);
    return this.subscribe(readKey, task, signal, false);
  }

  private subscribe<T>(key: string, task: Pending<T>, signal: AbortSignal | undefined, copy: boolean): Promise<T> {
    task.readers++;
    return new Promise((resolve, reject) => {
      let done = false;
      const leave = () => {
        done = true;
        signal?.removeEventListener("abort", abort);
        task.readers--;
      };
      const abort = () => {
        leave();
        if (!task.readers) {
          if (this.reads.get(key) === task) this.reads.delete(key);
          task.controller.abort();
        }
        reject(abortError());
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      task.result.then(value => {
        if (done) return;
        leave();
        try {
          if (task.controller.signal.aborted || task.current?.() === false) {
            task.controller.abort();
            throw abortError();
          }
          resolve(copy ? structuredClone(value) : value);
        } catch (error) { reject(error); }
      }, error => { if (!done) { leave(); reject(error); } });
    });
  }

  private async execute<T>(controller: AbortController, plan: RequestPlan, work: (life: RequestLifetime) => Promise<T>): Promise<T> {
    const abort = () => controller.abort();
    if (!plan.independent) this.active.add(controller);
    plan.signal?.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const life = {
      signal: controller.signal,
      timedOut: false,
      abort,
      refresh() {
        clearTimeout(timer);
        if (!controller.signal.aborted) {
          timer = setTimeout(() => { life.timedOut = true; abort(); }, plan.timeoutMs);
        }
      },
    };
    life.refresh();
    if (plan.write) { this.version.revision++; this.version.writers++; }
    try { return await work(life); }
    finally {
      if (plan.write) { this.version.writers--; this.version.revision++; }
      clearTimeout(timer);
      plan.signal?.removeEventListener("abort", abort);
      this.active.delete(controller);
    }
  }
}
