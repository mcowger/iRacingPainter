// Finds the customer ID on this PC, so that the user does not have to look it up.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

async function fromTradingPaints(appData: string): Promise<string | undefined> {
  const config = Bun.file(join(appData, "TradingPaints Downloader", "config.xml"));
  if (!(await config.exists())) return;
  return /<configname>User ID<\/configname>\s*<configvalue>\s*([1-9]\d*)\s*</.exec(await config.text())?.[1];
}

/** The newest simulator log names the driver who ran it. */
async function fromSimLogs(documents: string): Promise<string | undefined> {
  const logs: { path: string; time: number }[] = [];
  for (const folder of [join(documents, "iRacing"), join(documents, "iRacing", "logs")]) {
    for (const name of await readdir(folder).catch(() => [])) {
      if (!/^iRacingSim.*\.log$/i.test(name)) continue;
      const path = join(folder, name);
      logs.push({ path, time: (await stat(path)).mtimeMs });
    }
  }
  for (const { path } of logs.sort((a, b) => b.time - a.time)) {
    const id = /custID:([1-9]\d*) role:driver/.exec(await Bun.file(path).text())?.[1];
    if (id) return id;
  }
}

/** The user's customer ID as Trading Paints has it, or else as the simulator logged it. */
export async function findCustomer(appData: string, documents: string): Promise<string | undefined> {
  return (await fromTradingPaints(appData)) ?? (await fromSimLogs(documents));
}
