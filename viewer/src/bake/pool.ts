// A small pool of Bun workers. Each worker handles its messages in order; a task names the
// worker it must run on, so stages can keep per-unit state on a worker and still run in parallel.
// As in src/mesh/pool.ts: a compiled binary keeps a worker's path from the build root.
const workerUrl = /(\$bunfs|~BUN)/.test(import.meta.url)
  ? new URL("./src/bake/worker.ts", import.meta.url)
  : new URL("./worker.ts", import.meta.url);

export class WorkerPool {
  readonly workers: Worker[];
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  constructor(
    readonly size: number,
    url = workerUrl.href,
  ) {
    this.workers = Array.from({ length: size }, () => new Worker(url, { type: "module" }));
    for (const worker of this.workers) {
      worker.onmessage = (event: MessageEvent) => {
        const { id, result, error } = event.data as { id: number; result?: unknown; error?: string };
        const task = this.pending.get(id);
        if (!task) return;
        this.pending.delete(id);
        if (error === undefined) task.resolve(result);
        else task.reject(new Error(error));
      };
      worker.onerror = (event: ErrorEvent) => {
        for (const [id, task] of this.pending) {
          this.pending.delete(id);
          task.reject(new Error(event.message));
        }
      };
    }
  }

  run<T>(worker: number, message: { type: string; [key: string]: unknown }, transfer: Transferable[] = []): Promise<T> {
    const id = this.nextId++;
    const target = this.workers[((worker % this.size) + this.size) % this.size]!;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      target.postMessage({ ...message, id }, transfer);
    });
  }

  close(): void {
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
    for (const task of this.pending.values()) task.reject(new Error("worker pool closed"));
    this.pending.clear();
  }
}
