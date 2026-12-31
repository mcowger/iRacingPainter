/** Trading Paints uploads to My Paints, using an unofficial session cookie and web endpoints. */
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { readJson, writeJson } from "../ai/projects.ts";
import { decodeImage, encodeImage } from "../core/image.ts";
import { specToMip } from "../core/mip.ts";
import { HttpError } from "./http.ts";

export const DEFAULT_TP_URL = "https://www.tradingpaints.com";
const USER_AGENT = "irpaint (+https://github.com/mcowger/iRacingPainter)";

export interface TpProgress {
  percent: number;
  label: string;
}

export interface TpOptions {
  baseUrl?: string;
  onProgress?: (progress: TpProgress) => void;
}

export interface TpStatus {
  configured: boolean;
  memberId?: number;
}

interface SavedCookie {
  siteLoginV2: string;
  memberId?: number;
}

export async function readTpStatus(file: string): Promise<TpStatus> {
  const saved = await readJson<SavedCookie>(file);
  return saved?.siteLoginV2 ? { configured: true, memberId: saved.memberId } : { configured: false };
}

export async function clearTpCookie(file: string): Promise<void> {
  await rm(file, { force: true });
}

/** Accept a bare site_login_v2 value, "site_login_v2=...", or a whole Cookie header. */
export function extractSiteLogin(input: string): { value: string; memberId?: number } {
  const raw = input.trim().replace(/^cookie:\s*/i, "");
  const pair = raw.match(/(?:^|[;\s])site_login_v2=([^;\s]+)/) ?? raw.match(/^site_login_v2=([^;\s]+)/);
  let value = (pair ? pair[1] : raw).trim();
  if (!value || /[\s;]/.test(value)) throw new HttpError(400, "paste a site_login_v2 cookie value or cookie header");
  // Someone pasting the decoded "usr=...&hash=..." value gets the URL-encoded form TP sets.
  if (value.startsWith("usr=") && !value.includes("%")) value = encodeURIComponent(value);
  const memberId = Number(decodeURIComponent(value).match(/usr=(\d+)/)?.[1]) || undefined;
  return { value, memberId };
}

export async function saveTpCookie(file: string, input: string, options: TpOptions = {}): Promise<TpStatus> {
  const { value, memberId } = extractSiteLogin(input);
  await pageContext(value, options.baseUrl);
  await mkdir(dirname(file), { recursive: true });
  await writeJson(file, { siteLoginV2: value, memberId } satisfies SavedCookie, 0o600);
  return { configured: true, memberId };
}

interface MakeOption {
  id: number;
  name: string;
}

interface PageContext {
  fileId: string;
  makes: MakeOption[];
}

const decodeEntities = (text: string) =>
  text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();

function parsePage(html: string): PageContext | undefined {
  const fileId = html.match(/var file_id = "([^"]+)"/)?.[1];
  const select = html.match(/<select\b[^>]*\bname="uploadScheme_make"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  if (!fileId || !select) return undefined;
  const makes: MakeOption[] = [];
  for (const match of select.matchAll(/<option\b([^>]*)>([^<]*)<\/option>/g)) {
    const [, attrs, label] = match;
    if (attrs.includes("show_upload_is_parent")) continue;
    const id = Number(attrs.match(/\bvalue="(\d+)"/)?.[1]);
    if (id) makes.push({ id, name: decodeEntities(label) });
  }
  return { fileId, makes };
}

async function getPage(cookie: string, baseUrl: string): Promise<Response> {
  try {
    return await fetch(`${baseUrl}/upload/dashboard`, {
      headers: { Cookie: `site_login_v2=${cookie}`, "User-Agent": USER_AGENT },
      redirect: "follow",
    });
  } catch (error) {
    throw new HttpError(502, `cannot reach Trading Paints: ${(error as Error).message}`);
  }
}

async function pageContext(cookie: string, baseUrl = DEFAULT_TP_URL): Promise<PageContext> {
  const response = await getPage(cookie, baseUrl);
  const parsed = response.ok ? parsePage(await response.text()) : undefined;
  if (!parsed) {
    throw new HttpError(401, "Trading Paints did not accept that cookie. Copy site_login_v2 from a signed-in session.");
  }
  return parsed;
}

const normalizeName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export function matchMake(carName: string, makes: MakeOption[]): number {
  const wanted = normalizeName(carName);
  const found = makes.find((m) => normalizeName(m.name) === wanted);
  if (!found) throw new HttpError(400, `Trading Paints has no vehicle matching "${carName}"`);
  return found.id;
}

async function postJson(url: string, cookie: string, body: FormData | URLSearchParams, referer: string) {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Cookie: `site_login_v2=${cookie}`,
        "User-Agent": USER_AGENT,
        "X-Requested-With": "XMLHttpRequest",
        Referer: referer,
        ...(body instanceof URLSearchParams
          ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" }
          : {}),
      },
      body,
    });
  } catch (error) {
    throw new HttpError(502, `cannot reach Trading Paints: ${(error as Error).message}`);
  }
  const json = (await response.json().catch(() => undefined)) as
    { status?: string | number; output?: unknown } | undefined;
  if (!response.ok || !json || String(json.status) !== "1") {
    const detail =
      typeof json?.output === "string" ? json.output : `Trading Paints request failed (${response.status})`;
    throw new HttpError(response.status === 401 || response.status === 403 ? 401 : 502, detail);
  }
  return json.output;
}

const isTga = (bytes: Uint8Array) => bytes.length > 18 && bytes[1] <= 1 && [1, 2, 3, 9, 10, 11].includes(bytes[2]);

export interface UploadInput {
  carName: string;
  paintBytes: Uint8Array;
  specBytes?: Uint8Array;
}

export async function uploadToMyPaints(
  file: string,
  input: UploadInput,
  options: TpOptions = {},
): Promise<{ id: number; makeId: number; makeName: string; pic?: string; url: string }> {
  const saved = await readJson<SavedCookie>(file);
  if (!saved?.siteLoginV2) throw new HttpError(400, "save your Trading Paints cookie first");
  const baseUrl = options.baseUrl ?? DEFAULT_TP_URL;
  const progress = (percent: number, label: string) => options.onProgress?.({ percent, label });

  progress(5, input.specBytes ? "Preparing paint and spec map…" : "Preparing paint…");
  const image = await decodeImage(input.paintBytes).catch((error) => {
    throw new HttpError(422, `cannot read paint: ${error.message}`);
  });
  if (image.width !== image.height || (image.width !== 1024 && image.width !== 2048))
    throw new HttpError(
      422,
      `Trading Paints accepts 1024×1024 or 2048×2048 paints (this one is ${image.width}×${image.height})`,
    );
  const tga = isTga(input.paintBytes);
  const paintFile = tga ? input.paintBytes : await encodeImage(image, ".png");

  let mip: Uint8Array | undefined;
  if (input.specBytes)
    mip = await specToMip(input.specBytes).catch((error) => {
      throw new HttpError(422, `cannot convert spec map: ${error.message}`);
    });

  const context = await pageContext(saved.siteLoginV2, baseUrl);
  const makeId = matchMake(input.carName, context.makes);

  progress(20, "Uploading paint…");
  const paintForm = new FormData();
  paintForm.append(
    "showroomAddModal2_tga",
    new Blob([paintFile as Uint8Array<ArrayBuffer>]),
    tga ? "car.tga" : "car.png",
  );
  paintForm.append("showroomAddModal2_id", context.fileId);
  await postJson(
    `${baseUrl}/js/showroomUpload.php?cmd=uploadFile`,
    saved.siteLoginV2,
    paintForm,
    `${baseUrl}/upload/dashboard`,
  );

  if (mip) {
    progress(65, "Uploading spec map…");
    const specForm = new FormData();
    specForm.append("showroomAddModal2_spec", new Blob([mip as Uint8Array<ArrayBuffer>]), "car_spec.mip");
    await postJson(
      `${baseUrl}/js/showroomUpload.php?cmd=uploadSpec&id=${encodeURIComponent(context.fileId)}`,
      saved.siteLoginV2,
      specForm,
      `${baseUrl}/upload/dashboard`,
    );
  }

  progress(85, "Saving to My Paints…");
  const body = new URLSearchParams({
    uploadScheme_id: context.fileId,
    uploadScheme_where: "active",
    showroomAddModal2_decaluploaded: "0",
    showroomAddModal2_specuploaded: mip ? "1" : "0",
    uploadScheme_make: String(makeId),
    carNumberPersonal: "",
  });
  const out = (await postJson(
    `${baseUrl}/js/dashboard.php?cmd=uploadscheme&showroom=true`,
    saved.siteLoginV2,
    body,
    `${baseUrl}/upload/dashboard`,
  )) as { id?: number; make_id?: number; make_name?: string; make_name2?: string; pic?: string };
  const id = Number(out?.id);
  const makeNumber = Number(out?.make_id) || makeId;
  if (!id || !out?.make_name2)
    throw new HttpError(502, "Trading Paints uploaded the files but did not return a paint ID");
  return {
    id,
    makeId: makeNumber,
    makeName: out.make_name ?? input.carName,
    pic: out.pic,
    url: `${baseUrl}/dashboard/${makeNumber}/${out.make_name2}`,
  };
}
