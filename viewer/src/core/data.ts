/** Locating the data file. */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const NAME = "cars.irpack";
const DETAILED_NAME = "cars-full.irpack";

/** --data, then IRPAINT_DATA, then next to the executable, then ./ and ./dist. */
export function findPack(explicit?: string): string {
  const chosen = explicit ?? process.env.IRPAINT_DATA;
  if (chosen) {
    if (!existsSync(chosen)) throw new Error(`data file not found: ${chosen}`);
    return resolve(chosen);
  }
  const candidates = [
    join(dirname(process.execPath), NAME),
    resolve(NAME),
    resolve("dist", NAME),
    join(import.meta.dir, "../../../dist", NAME), // running from source
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error(`cannot find ${NAME}; pass --data <file> or set IRPAINT_DATA`);
  return found;
}

/** The optional file that keeps the captured pictures: explicit, IRPAINT_DETAILED_DATA, then the usual places. */
export function findDetailedPack(explicit?: string): string | undefined {
  const chosen = explicit ?? process.env.IRPAINT_DETAILED_DATA;
  if (chosen) {
    if (!existsSync(chosen)) throw new Error(`detailed data file not found: ${chosen}`);
    return resolve(chosen);
  }
  return [
    join(dirname(process.execPath), DETAILED_NAME),
    join(dirname(process.execPath), "../captures", DETAILED_NAME),
    resolve(DETAILED_NAME),
    resolve("captures", DETAILED_NAME),
    join(import.meta.dir, "../../../captures", DETAILED_NAME), // running from source
  ].find((path) => existsSync(path));
}
