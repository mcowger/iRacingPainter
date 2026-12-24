/** Locating the data files, downloading them, and telling whether newer ones are published. */
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Pack } from "./pack.ts";

declare const IRPAINT_VERSION: string | undefined; // the release tag, set by release builds

const NAME = "cars.irpack";
const DETAILED_NAME = "cars-full.irpack";
const RELEASES = "https://github.com/mcowger/iRacingPainter/releases";
const CAPTURES = "mcowger/iRacingPainter-captures"; // private; holds the detailed data file in Git LFS

export class MissingDataError extends Error {}

/** A release build fetches the file released with it, which is in a format it can read. */
export function dataUrl(): string {
  const version = typeof IRPAINT_VERSION === "string" ? IRPAINT_VERSION : "";
  return process.env.IRPAINT_DATA_URL || `${RELEASES}/${version ? `download/${version}` : "latest/download"}/${NAME}`;
}

/** Where updates come from: the newest release. A file in a format this build cannot read is refused. */
export const latestDataUrl = () => process.env.IRPAINT_DATA_URL || `${RELEASES}/latest/download/${NAME}`;

/** The user's own folder for downloaded data: under %LOCALAPPDATA% on Windows, the XDG data home elsewhere. */
function userDataDir(): string {
  if (process.platform === "win32")
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "irpaint");
  const xdg = process.env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share"), "irpaint");
}

/** Where a download goes: --data, then IRPAINT_DATA, then the user's data folder. */
export function downloadTarget(explicit?: string): string {
  return resolve(explicit || process.env.IRPAINT_DATA || join(userDataDir(), NAME));
}

/** Where the detailed data file is, or goes when there is none yet. */
export function detailedTarget(explicit?: string, data?: string): string {
  const chosen = explicit ?? process.env.IRPAINT_DETAILED_DATA;
  if (chosen) return resolve(chosen);
  return findDetailedPack(undefined, data) ?? join(dirname(downloadTarget(data)), DETAILED_NAME);
}

interface Download {
  url?: string;
  headers?: Record<string, string>;
  /** Named in errors instead of the URL. */
  source?: string;
  /** Called just before the target is replaced, to close it: Windows cannot replace an open file. */
  release?: () => void;
  /** Called as the file arrives; total is 0 when the server does not say. */
  progress?: Progress;
}

export type Progress = (received: number, total: number) => void;

/** Download a data file, replacing the target only once the whole file has arrived and opens. */
export async function downloadData(
  target: string,
  { url = dataUrl(), headers, source = url, release, progress }: Download = {},
): Promise<void> {
  const partial = `${target}.${process.pid}.part`;
  try {
    const response = await fetch(url, { headers });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    mkdirSync(dirname(target), { recursive: true });
    const total = Number(response.headers.get("content-length"));
    const writer = Bun.file(partial).writer();
    let received = 0;
    try {
      for await (const chunk of response.body!) {
        writer.write(chunk);
        await writer.flush();
        received += chunk.length;
        progress?.(received, total);
      }
    } finally {
      await writer.end();
    }
    Pack.open(partial).close();
    release?.();
    renameSync(partial, target);
  } catch (error) {
    throw new Error(`cannot download ${source} to ${target}: ${(error as Error).message}`, { cause: error });
  } finally {
    rmSync(partial, { force: true });
  }
}

const sums = new Map<string, { stamp: string; sum: string }>();

/** SHA-256 of a file, kept until the file changes. */
async function fileSum(path: string): Promise<string> {
  const { mtimeMs, size } = statSync(path);
  const stamp = `${mtimeMs}:${size}`;
  const known = sums.get(path);
  if (known?.stamp === stamp) return known.sum;
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  const sum = hasher.digest("hex");
  sums.set(path, { stamp, sum });
  return sum;
}

/** Whether the data file differs from the published one, going by the SHA256SUMS released beside it. */
export async function dataOutdated(path: string): Promise<boolean> {
  const url = latestDataUrl();
  const response = await fetch(new URL("SHA256SUMS", url));
  if (!response.ok)
    throw new Error(`cannot read the checksums beside ${url}: ${response.status} ${response.statusText}`);
  const name = basename(new URL(url).pathname);
  const line = (await response.text())
    .split("\n")
    .map((l) => l.trim().split(/\s+\*?/))
    .find(([, file]) => file === name);
  if (!line) throw new Error(`SHA256SUMS beside ${url} does not list ${name}`);
  return (await fileSum(path)) !== line[0];
}

async function githubToken(): Promise<string | undefined> {
  const set = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (set || !Bun.which("gh")) return set;
  const gh = Bun.spawn(["gh", "auth", "token"], { stdout: "pipe", stderr: "ignore" });
  const printed = (await new Response(gh.stdout).text()).trim();
  return (await gh.exited) === 0 ? printed : undefined;
}

/** The published detailed file, or nothing without a GitHub login that can read the captures repository. */
async function publishedDetailed() {
  const token = await githubToken();
  if (!token) return;
  const response = await fetch(`https://api.github.com/repos/${CAPTURES}/contents/${DETAILED_NAME}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.raw+json" },
  });
  if ([401, 403, 404].includes(response.status)) return;
  if (!response.ok) throw new Error(`cannot look up ${DETAILED_NAME}: ${response.status} ${response.statusText}`);
  const pointer = (await response.text()).match(/^oid sha256:([0-9a-f]{64})\nsize (\d+)$/m);
  if (!pointer) throw new Error(`${DETAILED_NAME} in ${CAPTURES} is not a Git LFS file`);
  return { token, oid: pointer[1], size: Number(pointer[2]) };
}

/** What can be offered for the detailed file: fetching it, replacing a different one, or nothing. */
export async function detailedOffer(path: string): Promise<"get" | "update" | null> {
  const published = await publishedDetailed();
  if (!published) return null;
  if (!existsSync(path)) return "get";
  return statSync(path).size !== published.size || (await fileSum(path)) !== published.oid ? "update" : null;
}

export async function downloadDetailed(target: string, release?: () => void, progress?: Progress): Promise<void> {
  const published = await publishedDetailed();
  if (!published)
    throw new Error(`no access to ${CAPTURES}; run "gh auth login" or set GH_TOKEN to a token that can read it`);
  const { token, oid, size } = published;
  const response = await fetch(`https://github.com/${CAPTURES}.git/info/lfs/objects/batch`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`x-access-token:${token}`)}`,
      accept: "application/vnd.git-lfs+json",
      "content-type": "application/vnd.git-lfs+json",
    },
    body: JSON.stringify({ operation: "download", transfers: ["basic"], objects: [{ oid, size }] }),
  });
  if (!response.ok) throw new Error(`cannot download ${DETAILED_NAME}: ${response.status} ${response.statusText}`);
  const { objects } = (await response.json()) as {
    objects: {
      actions?: { download: { href: string; header?: Record<string, string> } };
      error?: { message: string };
    }[];
  };
  const action = objects[0]?.actions?.download;
  if (!action) throw new Error(`cannot download ${DETAILED_NAME}: ${objects[0]?.error?.message ?? "not offered"}`);
  // The address is signed, so it is kept out of error messages.
  await downloadData(target, {
    url: action.href,
    headers: action.header,
    source: `${DETAILED_NAME} from ${CAPTURES}`,
    release,
    progress,
  });
}

/** --data, then IRPAINT_DATA, then the user's data folder, next to the executable, ./ and ./dist. */
export function findPack(explicit?: string): string {
  const chosen = explicit ?? process.env.IRPAINT_DATA;
  if (chosen) {
    if (!existsSync(chosen)) throw new MissingDataError(`data file not found: ${chosen}`);
    return resolve(chosen);
  }
  const candidates = [
    join(userDataDir(), NAME),
    join(dirname(process.execPath), NAME),
    resolve(NAME),
    resolve("dist", NAME),
    join(import.meta.dir, "../../../dist", NAME), // running from source
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found)
    throw new MissingDataError(`cannot find ${NAME}; run "irpaint download", pass --data <file> or set IRPAINT_DATA`);
  return found;
}

/** The optional file that keeps the captured pictures: explicit, IRPAINT_DETAILED_DATA, beside the data file, then the usual places. */
export function findDetailedPack(explicit?: string, data?: string): string | undefined {
  const chosen = explicit ?? process.env.IRPAINT_DETAILED_DATA;
  if (chosen) {
    if (!existsSync(chosen)) throw new MissingDataError(`detailed data file not found: ${chosen}`);
    return resolve(chosen);
  }
  return [
    join(dirname(downloadTarget(data)), DETAILED_NAME),
    join(userDataDir(), DETAILED_NAME),
    join(dirname(process.execPath), DETAILED_NAME),
    join(dirname(process.execPath), "../captures", DETAILED_NAME),
    resolve(DETAILED_NAME),
    resolve("captures", DETAILED_NAME),
    join(import.meta.dir, "../../../captures", DETAILED_NAME), // running from source
  ].find((path) => existsSync(path));
}
