const POLL_MS = 50;

export class Interrupted extends Error {
  constructor() {
    super("stopped");
  }
}

let requested = () => false;
let raised = false;

/** Make the next sleep after stopRequested turns true throw, once, so cleanup can still wait. */
export function watchForStop(stopRequested: () => boolean): void {
  requested = stopRequested;
  raised = false;
}

/** Whether a sleep has thrown for the stop requested, even if its error was swallowed. */
export function stopRaised(): boolean {
  return raised;
}

export async function sleep(seconds: number): Promise<void> {
  const end = performance.now() + seconds * 1000;
  do {
    if (!raised && requested()) {
      raised = true;
      throw new Interrupted();
    }
    await Bun.sleep(Math.max(0, Math.min(POLL_MS, end - performance.now())));
  } while (performance.now() < end);
}
