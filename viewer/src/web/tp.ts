/** Upload the shown paint to Trading Paints My Paints, with a cookie dialog for its session. */
import { element, node } from "./ai-common.ts";

export type TpSource =
  | {
      kind: "viewer";
      carId: string;
      paintPath?: string;
      specPath?: string;
      paintFile?: File;
      specFile?: File;
    }
  | { kind: "ai"; carId: string; projectId: string; version: number };

interface TpStatus {
  configured: boolean;
  memberId?: number;
}

interface UploadResult {
  id: number;
  url: string;
  makeName: string;
}

const dialog = element<HTMLDialogElement>("tp-setup");
const cookieInput = element<HTMLInputElement>("tp-cookie");
const cookieSet = element("tp-cookie-set");
const removeButton = element<HTMLButtonElement>("tp-cookie-remove");
const saveButton = element<HTMLButtonElement>("tp-cookie-save");
const errorLine = element("tp-setup-error");
const uploadButton = element<HTMLButtonElement>("tp-upload");
const statusLine = element("tp-status");

let providers: { viewer?: () => TpSource | undefined; ai?: () => TpSource | undefined } = {};
let lastKey = "";
let resumeAfterSave = false;

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const form = body instanceof FormData;
  const response = await fetch(path, {
    method,
    headers:
      method === "GET" ? undefined : { "x-irpaint": "1", ...(form ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  if (!response.ok) {
    const failed = (await response.json().catch(() => ({}))) as { error?: string };
    const error = new Error(failed.error ?? `${response.status} ${response.statusText}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return response.json() as Promise<T>;
}

function source(): TpSource | undefined {
  return providers.ai?.() ?? providers.viewer?.();
}

export function setTpProviders(next: Partial<typeof providers>) {
  providers = { ...providers, ...next };
  refreshTp();
}

function idleLabel() {
  const current = source();
  return current?.kind === "ai" ? `Upload v${current.version} to Trading Paints` : "Upload to Trading Paints";
}

/** Show the upload button while a paint is on the car; clear the status line when the paint changes. */
export function refreshTp() {
  const current = source();
  element("tp-row").hidden = !current;
  if (!uploadButton.disabled) uploadButton.textContent = idleLabel();
  const key = current
    ? current.kind === "ai"
      ? `ai:${current.projectId}:${current.version}:${current.carId}`
      : `viewer:${current.carId}:${current.paintPath ?? ""}:${current.specPath ?? ""}:${current.paintFile?.name ?? ""}:${current.specFile?.name ?? ""}`
    : "";
  if (key !== lastKey) {
    lastKey = key;
    statusLine.replaceChildren();
  }
}

function renderStatus(status: TpStatus) {
  cookieSet.textContent = status.configured ? `✓ saved${status.memberId ? ` (member ${status.memberId})` : ""}` : "";
  removeButton.hidden = !status.configured;
  cookieSet.classList.toggle("ok", status.configured);
}

async function openSetup(message = "") {
  cookieInput.value = "";
  errorLine.textContent = message;
  renderStatus(await api<TpStatus>("/api/tp"));
  if (!dialog.open) dialog.showModal();
}

/** Stream stage progress from the server; resolves with the result or throws the reported error. */
async function uploadForm(form: FormData, onProgress: (percent: number, label: string) => void): Promise<UploadResult> {
  const response = await fetch("/api/tp/upload", {
    method: "POST",
    headers: { "x-irpaint": "1" },
    body: form,
  });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/x-ndjson")) {
    const failed = (await response.json().catch(() => ({}))) as { error?: string };
    const error = new Error(failed.error ?? `${response.status} ${response.statusText}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  if (!response.body) throw new Error("the upload returned no stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: UploadResult | undefined;
  const handle = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as
      | { type: "progress"; percent: number; label: string }
      | { type: "done"; result: UploadResult }
      | { type: "error"; error: string; status: number };
    if (event.type === "progress") onProgress(event.percent, event.label);
    else if (event.type === "done") result = event.result;
    else {
      const error = new Error(event.error) as Error & { status?: number };
      error.status = event.status;
      throw error;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) handle(line);
    if (done) break;
  }
  if (buffer.trim()) handle(buffer);
  if (!result) throw new Error("the upload ended without a result");
  return result;
}

async function upload(current: TpSource, onProgress: (percent: number, label: string) => void): Promise<UploadResult> {
  const form = new FormData();
  form.set("car", current.carId);
  if (current.kind === "viewer") {
    if (current.paintPath) form.set("paintPath", current.paintPath);
    if (current.specPath) form.set("specPath", current.specPath);
    if (current.paintFile) form.set("paint", current.paintFile, current.paintFile.name);
    if (current.specFile) form.set("spec", current.specFile, current.specFile.name);
    return uploadForm(form, onProgress);
  }
  const base = `/api/ai/projects/${encodeURIComponent(current.projectId)}/file?path=${encodeURIComponent(`versions/${current.version}`)}`;
  const [paint, spec] = await Promise.all([
    fetch(`${base}/car.tga`).then(async (r) => {
      if (!r.ok) throw new Error("cannot read the version's paint file");
      return r.blob();
    }),
    fetch(`${base}/car_spec.tga`).then(async (r) => {
      if (!r.ok) throw new Error("cannot read the version's spec map");
      return r.blob();
    }),
  ]);
  form.set("paint", paint, "car.tga");
  form.set("spec", spec, "car_spec.tga");
  return uploadForm(form, onProgress);
}

async function runUpload() {
  const current = source();
  if (!current || uploadButton.disabled) return;
  uploadButton.disabled = true;
  uploadButton.classList.add("uploading");
  uploadButton.style.setProperty("--progress", "0%");
  uploadButton.textContent = "Starting upload…";
  try {
    const result = await upload(current, (percent, label) => {
      uploadButton.textContent = label;
      uploadButton.style.setProperty("--progress", `${percent}%`);
    });
    uploadButton.style.setProperty("--progress", "100%");
    statusLine.replaceChildren(
      `Uploaded to My Paints for ${result.makeName}. `,
      node("a", { href: result.url, target: "_blank", rel: "noopener noreferrer" }, "Open on Trading Paints"),
    );
  } catch (error) {
    const failed = error as Error & { status?: number };
    statusLine.textContent = failed.message;
    if (failed.status === 401) await openSetup(failed.message);
  } finally {
    uploadButton.disabled = false;
    uploadButton.classList.remove("uploading");
    uploadButton.style.removeProperty("--progress");
    uploadButton.textContent = idleLabel();
  }
}

uploadButton.addEventListener("click", async () => {
  try {
    const status = await api<TpStatus>("/api/tp");
    if (!status.configured) {
      resumeAfterSave = true;
      await openSetup("Save your Trading Paints cookie first.");
      return;
    }
    await runUpload();
  } catch (error) {
    statusLine.textContent = (error as Error).message;
  }
});

element("tp-settings").addEventListener("click", () => {
  openSetup().catch((error) => {
    errorLine.textContent = (error as Error).message;
    if (!dialog.open) dialog.showModal();
  });
});
element("tp-setup-close").addEventListener("click", () => {
  resumeAfterSave = false;
  dialog.close();
});

element<HTMLFormElement>("tp-cookie-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!cookieInput.value.trim()) return;
  saveButton.disabled = true;
  errorLine.textContent = "";
  try {
    renderStatus(await api<TpStatus>("/api/tp", "PUT", { cookie: cookieInput.value.trim() }));
    cookieInput.value = "";
    const resume = resumeAfterSave;
    resumeAfterSave = false;
    dialog.close();
    if (resume) await runUpload();
  } catch (error) {
    errorLine.textContent = (error as Error).message;
  } finally {
    saveButton.disabled = false;
  }
});

removeButton.addEventListener("click", async () => {
  try {
    await api("/api/tp", "DELETE");
    renderStatus({ configured: false });
    cookieInput.value = "";
  } catch (error) {
    errorLine.textContent = (error as Error).message;
  }
});
