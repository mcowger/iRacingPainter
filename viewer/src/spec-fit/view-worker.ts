// Runs one view's feature extraction in its own worker.
import { extractView, type ViewOptions } from "./features.ts";

self.onmessage = async (event: MessageEvent) => {
  const options = event.data as ViewOptions;
  try {
    const pairs = await extractView(options);
    const transfer = pairs.flatMap((pair) => [pair.inputs.buffer, pair.targets.buffer]);
    self.postMessage({ pairs }, { transfer } as StructuredSerializeOptions);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
