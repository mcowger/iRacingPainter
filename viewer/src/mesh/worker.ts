// Worker entry for the mesh stages. A compiled binary needs this file listed as its own entry point.
import { type Job, runJob } from "./jobs";

interface Request {
  id: number;
  job: Job;
}

self.onmessage = async (event: MessageEvent<Request>) => {
  const { id, job } = event.data;
  try {
    const { value, transfer } = await runJob(job);
    self.postMessage({ id, value }, transfer ? { transfer } : undefined);
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
};
