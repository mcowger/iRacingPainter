// A fixed set of workers that run the stage units handed to them, one job at a time each.
import type { Job, ResultOf } from "./jobs";

interface Task {
  id: number;
  job: Job;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

// A compiled binary flattens the main script into /$bunfs/root, while explicit entry points keep
// their path from the build root; in development the worker sits next to this file.
const workerUrl = /(\$bunfs|~BUN)/.test(import.meta.url)
  ? new URL("./src/mesh/worker.ts", import.meta.url)
  : new URL("./worker.ts", import.meta.url);

export class Pool {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly current = new Map<Worker, Task>();
  private readonly queue: Omit<Task, "id">[] = [];
  private nextId = 1;

  constructor(count: number) {
    if (!(Number.isInteger(count) && count >= 1)) throw new Error(`worker count must be a positive integer`);
    for (let i = 0; i < count; i++) {
      const worker = new Worker(workerUrl.href);
      worker.onmessage = (event: MessageEvent<{ id: number; value?: unknown; error?: string }>) => {
        const task = this.current.get(worker);
        if (!task || task.id !== event.data.id) return;
        this.current.delete(worker);
        if (event.data.error !== undefined) task.reject(new Error(event.data.error));
        else task.resolve(event.data.value);
        this.idle.push(worker);
        this.dispatch();
      };
      worker.onerror = (event: ErrorEvent) => {
        const task = this.current.get(worker);
        this.current.delete(worker);
        task?.reject(new Error(event.message || "mesh worker failed"));
      };
      this.workers.push(worker);
      this.idle.push(worker);
    }
  }

  run<J extends Job>(job: J): Promise<ResultOf<J>> {
    const { promise, resolve, reject } = Promise.withResolvers<ResultOf<J>>();
    this.queue.push({ job, resolve: resolve as (value: unknown) => void, reject });
    this.dispatch();
    return promise;
  }

  /** Run jobs concurrently and collect their results in job order. */
  async map<J extends Job>(jobs: J[]): Promise<ResultOf<J>[]> {
    return Promise.all(jobs.map((job) => this.run(job)));
  }

  /** Run jobs concurrently, handing each result to `each` as soon as it arrives. */
  async each<J extends Job>(jobs: J[], each: (result: ResultOf<J>, index: number) => void = () => {}): Promise<void> {
    await Promise.all(
      jobs.map((job, index) =>
        this.run(job).then((result) => {
          each(result, index);
        }),
      ),
    );
  }

  close(): void {
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
    this.idle.length = 0;
    this.queue.length = 0;
  }

  private dispatch(): void {
    while (this.idle.length && this.queue.length) {
      const worker = this.idle.pop()!;
      const task = this.queue.shift()!;
      const id = this.nextId++;
      this.current.set(worker, { ...task, id });
      worker.postMessage({ id, job: task.job });
    }
  }
}
