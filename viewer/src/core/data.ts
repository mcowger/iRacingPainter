/** Locating the data file, and downloading it from a GitHub release. */
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Pack } from "./pack.ts";

declare const IRPAINT_VERSION: string | undefined; // the release tag, set by release builds

const NAME = "cars.irpack";
const DETAILED_NAME = "cars-full.irpack";
const RELEASES = "https://github.com/mcowger/iRacingPainter/releases";

export class MissingDataError extends Error {}

/** A release build fetches the file released with it, which is in a format it can read. */
export function dataUrl(): string {
  const version = typeof IRPAINT_VERSION === "string" ? IRPAINT_VERSION : "";
  return process.env.IRPAINT_DATA_URL || `${RELEASES}/${version ? `download/${version}` : "latest/download"}/${NAME}`;
}

/** Where a download goes: --data, then IRPAINT_DATA, then next to the program (dist/ when running from source). */
export function downloadTarget(explicit?: string): string {
  const compiled = /\$bunfs|~BUN/.test(import.meta.dir);
  return resolve(explicit ?? process.env.IRPAINT_DATA
    ?? join(compiled ? dirname(process.execPath) : join(import.meta.dir, "../../../dist"), NAME));
}

/** Download the data file, replacing the target only once the whole file has arrived and opens. */
export async function downloadData(target: string): Promise<void> {
  const url = dataUrl();
  const partial = `${target}.${process.pid}.part`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    mkdirSync(dirname(target), { recursive: true });
    await Bun.write(partial, await response.bytes());
    Pack.open(partial).close();
    renameSync(partial, target);
  } catch (error) {
    throw new Error(`cannot download ${url} to ${target}: ${(error as Error).message}`);
  } finally {
    rmSync(partial, { force: true });
  }
}

/** --data, then IRPAINT_DATA, then next to the executable, then ./ and ./dist. */
export function findPack(explicit?: string): string {
  const chosen = explicit ?? process.env.IRPAINT_DATA;
  if (chosen) {
    if (!existsSync(chosen)) throw new MissingDataError(`data file not found: ${chosen}`);
    return resolve(chosen);
  }
  const candidates = [
    join(dirname(process.execPath), NAME),
    resolve(NAME),
    resolve("dist", NAME),
    join(import.meta.dir, "../../../dist", NAME), // running from source
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new MissingDataError(`cannot find ${NAME}; run "irpaint download", pass --data <file> or set IRPAINT_DATA`);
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
