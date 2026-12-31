/** AI Assisted Creation: projects, versions and the chat that drives the agent. Server: src/ai. */
import type { Activity, AiState, Project, ProjectEvent, ProjectSummary, Usage, Version } from "../ai/api.ts";
import type { Rgb } from "../core/rgb.ts";
import type { SpecMap } from "../core/spec.ts";
import { clearChat, showEntry, showError, showNote } from "./ai-chat.ts";
import { call, element, get, node } from "./ai-common.ts";
import { openSetup, startSetup } from "./ai-setup.ts";
import { refreshTp, setTpProviders } from "./tp.ts";

/** What AI mode needs from the viewer. */
export interface Viewer {
  cars: { id: string; name: string }[];
  /** Take over the preview, or give it back to what the viewer was showing. */
  takeOver(on: boolean): void;
  setCar(id: string): Promise<void>;
  /** Swap the paint and spec map, leaving the camera alone; blank without arguments. */
  show(paint?: Rgb, spec?: SpecMap): void;
  readPixels(response: Response): Promise<Rgb>;
}

const POLL_MS = 3000; // for the running marks of projects that are not open
const MIN_SPLIT = 20;
const MAX_SPLIT = 80;

const toggle = element<HTMLButtonElement>("ai-toggle");
const projectList = element("ai-project-list");
const newBox = element<HTMLDetailsElement>("ai-new");
const newForm = element<HTMLFormElement>("ai-new-form");
const newName = element<HTMLInputElement>("ai-new-name");
const newCar = element<HTMLSelectElement>("ai-new-car");
const carSelect = element<HTMLSelectElement>("car");
const versionList = element("ai-version-list");
const versionActions = element("ai-version-actions");
const download = element<HTMLAnchorElement>("ai-download");
const downloadLog = element<HTMLAnchorElement>("ai-download-log");
const restoreButton = element<HTMLButtonElement>("ai-restore");
const usageLine = element("ai-usage");
const modelButton = element<HTMLButtonElement>("ai-settings");
const form = element<HTMLFormElement>("ai-composer");
const input = element<HTMLTextAreaElement>("ai-text");
const fileInput = element<HTMLInputElement>("ai-files");
const attachments = element("ai-attachments");
const sendButton = element<HTMLButtonElement>("ai-send");
const stopButton = element<HTMLButtonElement>("ai-stop");
const activity = element("ai-activity");
const [activityDot, activityText] = activity.children as unknown as HTMLElement[];
/** How often the status line's clock and rate are redrawn. */
const STATUS_MS = 250;
const CHARS_PER_TOKEN = 4; // providers count tokens only at the end of a reply
/** The open project's last reported activity, on this clock, and whether its event stream is down. */
let doing: (Activity & { since: number }) | undefined;
let offline = false;
const divider = element("divider");
const narrow = matchMedia("(max-width: 800px)");
const panels = element("ai-panels");
const versionsPanel = element("ai-versions");
const back = element("ai-back");
const mobileModel = element("ai-models");

let viewer: Viewer;
let projects: ProjectSummary[] = [];
let project: Project | undefined; // the open one, once it has been read
let openId: string | undefined;
let events: EventSource | undefined;
let pending: ProjectEvent[] | undefined; // events that arrived while the project was being read
let shown: number | undefined; // version on the car
let syncSerial = 0;
let pixelSerial = 0;
let poll: ReturnType<typeof setInterval> | undefined;
/** Unsent text and attachments, per project. */
const drafts = new Map<string, { text: string; files: File[] }>();

const active = () => document.body.classList.contains("ai");
const route = (id: string) => `projects/${encodeURIComponent(id)}`;
const fileUrl = (id: string) => (path: string) => `/api/ai/${route(id)}/file?path=${encodeURIComponent(path)}`;
const carName = (id: string) => viewer.cars.find((c) => c.id === id)?.name ?? id;
const fail = (error: unknown) => {
  console.error(error);
  if (narrow.matches && active() && document.body.dataset.panel === "projects") {
    alert((error as Error).message);
    return;
  }
  if (narrow.matches) panel("chat");
  showError((error as Error).message);
};

function draft(id: string) {
  let found = drafts.get(id);
  if (!found) drafts.set(id, (found = { text: "", files: [] }));
  return found;
}

// Projects

function renderProjects() {
  projectList.replaceChildren(
    ...projects.map((p) => {
      const running = p.running ? node("span", { className: "running", title: "Running" }) : "";
      const choose = node(
        "button",
        { type: "button", className: "choose" },
        node("span", {}, p.name, running),
        node("small", {}, carName(p.car)),
      );
      choose.setAttribute("aria-pressed", String(p.id === openId));
      choose.addEventListener("click", () => open(p.id));
      const remove = node("button", { type: "button", className: "delete", title: `Delete ${p.name}` }, "✕");
      remove.setAttribute("aria-label", `Delete ${p.name}`);
      remove.addEventListener("click", () => removeProject(p).catch(fail));
      return node("li", {}, choose, remove);
    }),
  );
}

async function listProjects() {
  const listed = (await get<ProjectSummary[]>("projects")).sort((a, b) => b.updated - a.updated);
  // The open project's events are fresher than the list.
  for (const p of listed) if (p.id === project?.id) p.running = project.running;
  const summary = (all: ProjectSummary[]) => JSON.stringify(all.map((p) => [p.id, p.name, p.running]));
  const same = summary(listed) === summary(projects);
  projects = listed;
  if (!same) renderProjects();
}

/** Forget the open project. */
function close() {
  if (openId) draft(openId).text = input.value;
  events?.close();
  events = doing = undefined;
  offline = false;
  openId = project = shown = pending = undefined;
  panel("projects");
  syncSerial++;
  pixelSerial++;
  input.value = "";
  clearChat();
  renderVersions();
  renderStatus();
  renderAttachments();
}

async function open(id: string) {
  if (id === openId) {
    panel("chat");
    return;
  }
  close();
  openId = id;
  panel("chat");
  localStorage.setItem("ai-project", id);
  input.value = draft(id).text;
  renderAttachments();
  renderProjects();
  showNote("Loading…");
  viewer.show();
  const car = projects.find((p) => p.id === id)?.car;
  if (car) viewer.setCar(car).catch(fail);
  events = new EventSource(`/api/ai/${route(id)}/events`);
  events.onmessage = ({ data }) => {
    const event = JSON.parse(data) as ProjectEvent;
    if (pending) pending.push(event);
    else if (project) handle(event);
  };
  events.onopen = () => {
    offline = false;
    sync(id); // also after a reconnection, to catch up on what was missed
  };
  events.onerror = () => {
    offline = true;
    renderActivity();
  };
  await sync(id);
}

/** Read the open project, then apply what happened meanwhile. */
async function sync(id: string) {
  const serial = ++syncSerial;
  pending ??= [];
  try {
    const found = await get<Project>(route(id));
    if (serial !== syncSerial) return;
    const first = !project;
    const latest = found.versions.at(-1);
    const previous = project?.versions.at(-1)?.n;
    project = found;
    if (first) {
      if (found.transcript.length) clearChat();
      else showNote("Describe the paint you want, or attach concept art.");
    }
    for (const entry of found.transcript) showEntry(entry, fileUrl(id));
    renderStatus();
    renderVersions();
    if (latest && (first || latest.n !== previous)) preview(latest.n);
    const queued = pending!;
    pending = undefined;
    queued.forEach(handle);
  } catch (error) {
    if (serial !== syncSerial) return;
    pending = undefined;
    if (!project) showNote("");
    fail(error);
  }
}

function handle(event: ProjectEvent) {
  const current = project!;
  if (event.type === "entry") {
    if (!current.transcript.length) clearChat();
    const at = current.transcript.findIndex((e) => e.id === event.entry.id);
    if (at < 0) current.transcript.push(event.entry);
    else current.transcript[at] = event.entry;
    showEntry(event.entry, fileUrl(current.id));
  } else if (event.type === "status") {
    current.running = event.running;
    current.usage = event.usage;
    const listed = projects.find((p) => p.id === current.id);
    if (listed && listed.running !== event.running) {
      listed.running = event.running;
      renderProjects();
    }
    renderStatus();
  } else if (event.type === "activity") {
    const changed = doing?.phase !== event.activity.phase || doing.tool !== event.activity.tool;
    doing = { ...event.activity, since: Date.now() - event.activity.elapsed };
    // Deltas arrive far faster than the line is worth redrawing; the clock below picks them up.
    if (changed) renderActivity();
  } else if (event.type === "version") {
    const at = current.versions.findIndex((v) => v.n === event.version.n);
    if (at < 0) current.versions.push(event.version);
    else current.versions[at] = event.version;
    renderVersions();
    preview(event.version.n);
  } else showError(event.message);
}

async function removeProject({ id, name }: ProjectSummary) {
  if (!confirm(`Delete the project ${name}, with its design and versions? This cannot be undone.`)) return;
  await call(route(id), "DELETE");
  if (id === openId) {
    close();
    viewer.show();
    showNote("Choose a project, or create one.");
  }
  drafts.delete(id);
  await listProjects();
}

async function create() {
  const name = newName.value.trim();
  if (!name) return;
  const made: ProjectSummary = await (await call("projects", "POST", { name, car: newCar.value })).json();
  newName.value = "";
  newBox.open = false;
  projects = [made, ...projects.filter((p) => p.id !== made.id)];
  renderProjects();
  await open(made.id);
}

// Versions

/** Put a version on the car. */
async function preview(n: number) {
  const id = openId;
  if (!id) return;
  const serial = ++pixelSerial;
  shown = n;
  renderVersions();
  try {
    const [paint, spec] = await Promise.all(
      ["paint", "spec"].map(async (kind) =>
        viewer.readPixels(await call(`${route(id)}/pixels?version=${n}&kind=${kind}`)),
      ),
    );
    if (serial === pixelSerial) viewer.show(paint, spec as SpecMap);
  } catch (error) {
    if (serial === pixelSerial) fail(error);
  }
}

function describe({ n, created, report }: Version) {
  const { missed, paintable, mirror } = report;
  return (
    `Version ${n}, ${new Date(created).toLocaleString()}\n` +
    `${missed} of ${paintable} texels missed, left/right difference ${mirror.mean.toFixed(1)}`
  );
}

function renderVersions() {
  refreshTp();
  const versions = project?.versions ?? [];
  versionsPanel.hidden = !project;
  element("ai-count").textContent = versions.length ? `(${versions.length})` : "";
  element("ai-no-versions").hidden = versions.length > 0;
  versionList.replaceChildren(
    ...versions.toReversed().map((version) => {
      const button = node("button", { type: "button", title: describe(version) });
      if (version.previews[0])
        button.append(node("img", { src: fileUrl(project!.id)(version.previews[0]), alt: "", loading: "lazy" }));
      button.append(node("span", {}, `v${version.n}`));
      button.setAttribute("aria-pressed", String(version.n === shown));
      button.addEventListener("click", () => preview(version.n));
      return node("li", {}, button);
    }),
  );
  versionActions.hidden = !project || shown === undefined;
  if (!project || shown === undefined) return;
  download.href = `/api/ai/${route(project.id)}/versions/${shown}/download`;
  downloadLog.href = `${download.href}?log`;
  download.textContent = `Export v${shown}`;
  restoreButton.textContent = `Restore v${shown}`;
}

async function restore() {
  if (!openId || shown === undefined) return;
  restoreButton.disabled = true;
  try {
    await call(`${route(openId)}/versions/${shown}/restore`, "POST");
    restoreButton.textContent = "Restored";
  } catch (error) {
    fail(error);
  } finally {
    restoreButton.disabled = false;
  }
}

// Chat

const tokens = (n: number) =>
  n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`;
const spent = ({ input, output, cost }: Usage) =>
  `${tokens(input)} in · ${tokens(output)} out · $${cost.toFixed(cost < 1 ? 3 : 2)}`;

function activityLine(): string {
  if (offline) return "Reconnecting…";
  if (!project?.running) return "Idle";
  if (!doing) return "Waiting…";
  const elapsed = Date.now() - doing.since;
  const time = `${(elapsed / 1000).toFixed(1)}s`;
  // The first moments would give a wild rate.
  const rate = `~${Math.round(doing.chars / CHARS_PER_TOKEN / (Math.max(elapsed, STATUS_MS) / 1000))} tok/s`;
  switch (doing.phase) {
    case "waiting":
      return `Waiting… ${time}`;
    case "thinking":
      return `Thinking… ${rate}`;
    case "receiving":
      return `Receiving… ${rate}`;
    case "preparing":
      return `Writing call… (${doing.tool ?? "tool"}, ${rate})`;
    case "executing":
      return `Executing… (${doing.tool}, ${time})`;
    case "retrying":
      return `Retrying ${doing.attempt}… ${time}`;
    case "compacting":
      return `Compacting history… ${time}`;
    case "stopping":
      return `Stopping… ${time}`;
  }
}

function renderActivity() {
  activity.hidden = !project && !offline;
  activity.classList.toggle("idle", !offline && !project?.running);
  activityDot.hidden = !project?.running || offline;
  activityText.textContent = activityLine();
}

setInterval(() => {
  if (project?.running && !offline) renderActivity();
}, STATUS_MS);

function renderStatus() {
  const running = project?.running ?? false;
  usageLine.textContent = project ? spent(project.usage) : "";
  element("ai-cost").textContent = project ? `$${project.usage.cost.toFixed(2)}` : "";
  if (!running) doing = undefined;
  renderActivity();
  stopButton.hidden = !running;
  sendButton.textContent = running ? "Steer" : "Send";
  sendButton.setAttribute("aria-label", sendButton.textContent);
  sendButton.title = running ? "Reaches the agent after its current step" : "";
  sendButton.disabled = input.disabled = fileInput.disabled = !openId;
}

const previews = new Map<File, string>();

function renderAttachments() {
  const files = openId ? draft(openId).files : [];
  attachments.replaceChildren(
    ...files.map((file) => {
      let src = previews.get(file);
      if (!src) previews.set(file, (src = URL.createObjectURL(file)));
      const remove = node("button", { type: "button", title: `Remove ${file.name}` }, "✕");
      remove.addEventListener("click", () => {
        files.splice(files.indexOf(file), 1);
        release(file);
        renderAttachments();
      });
      return node("li", { title: file.name }, node("img", { src, alt: file.name }), remove);
    }),
  );
}

function release(file: File) {
  URL.revokeObjectURL(previews.get(file)!);
  previews.delete(file);
}

const ATTACHABLE = ["image/png", "image/jpeg", "image/webp", "image/gif"]; // what the server takes

function attach(files: Iterable<File>) {
  if (!openId) return;
  const images = [...files].filter((f) => f.type.startsWith("image/"));
  draft(openId).files.push(...images.filter((f) => ATTACHABLE.includes(f.type)));
  if (images.some((f) => !ATTACHABLE.includes(f.type))) fail(new Error("only PNG, JPEG, WebP and GIF can be attached"));
  renderAttachments();
}

const sending = new Set<string>();
// The name each file was saved under, so a message sent again does not upload it again.
const uploaded = new WeakMap<File, string>();

async function send() {
  const id = openId;
  if (!id || sending.has(id)) return;
  const own = draft(id);
  const text = input.value.trim();
  const files = [...own.files];
  if (!text && !files.length) return;
  sending.add(id);
  if (narrow.matches) input.blur();
  input.value = own.text = "";
  try {
    const uploads: string[] = [];
    for (const file of files) {
      let name = uploaded.get(file);
      if (!name) {
        const response = await call(`${route(id)}/uploads?name=${encodeURIComponent(file.name)}`, "POST", file);
        uploaded.set(file, (name = (await response.json()).name as string));
      }
      uploads.push(name);
    }
    await call(`${route(id)}/message`, "POST", { text, uploads });
    own.files = own.files.filter((f) => !files.includes(f));
    files.forEach(release);
    if (id === openId) renderAttachments();
  } catch (error) {
    // What was typed comes back, unless more has been typed since.
    if (id === openId) {
      input.value ||= text;
      fail(error);
    } else own.text ||= text;
  } finally {
    sending.delete(id);
  }
}

// Mode

function enter() {
  if (active()) return;
  document.body.classList.add("ai");
  panel("projects");
  fitViewport();
  toggle.setAttribute("aria-pressed", "true");
  localStorage.setItem("ai-mode", "1");
  viewer.takeOver(true);
  carSelect.disabled = true;
  poll = setInterval(() => listProjects().catch(console.error), POLL_MS);
  showNote("Choose a project, or create one.");
  renderStatus();
  listProjects()
    .then(() => {
      if (!active() || openId) return;
      const last = localStorage.getItem("ai-project");
      const found = projects.find((p) => p.id === last) ?? projects[0];
      newBox.open = !found;
      if (found) return open(found.id);
    })
    .catch(fail);
}

function leave() {
  if (!active()) return;
  close();
  clearInterval(poll);
  document.body.classList.remove("ai");
  toggle.setAttribute("aria-pressed", "false");
  localStorage.removeItem("ai-mode");
  carSelect.disabled = false;
  viewer.takeOver(false);
}

// Mobile navigation. Keep the project stream and draft alive behind the project list.
function panel(name: "chat" | "versions" | "view" | "projects") {
  document.body.dataset.panel = name;
  const listing = name === "projects";
  const selected = projects.find((p) => p.id === openId);
  element("ai-title").textContent = listing ? "AI Assisted Creation" : (selected?.name ?? "");
  element("ai-car").textContent = !listing && selected ? carName(selected.car) : "";
  back.hidden = listing && !openId;
  back.setAttribute("aria-label", listing ? "Back to project" : "Projects");
  for (const button of panels.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.panel === name));
  }
}

function fitViewport() {
  const viewport = window.visualViewport;
  if (!active() || !narrow.matches || !viewport || viewport.scale !== 1) return;
  // iOS shrinks the visual viewport, not the layout viewport, when the keyboard opens.
  document.body.classList.toggle("keyboard-open", document.documentElement.clientHeight - viewport.height > 120);
  document.body.style.setProperty("--visible-height", `${viewport.height}px`);
  document.body.style.setProperty("--visible-top", `${viewport.offsetTop}px`);
}

function layout() {
  if (narrow.matches) {
    panels.after(versionsPanel);
    fileInput.parentElement!.after(modelButton);
  } else {
    element("angles").after(versionsPanel);
    activity.before(modelButton);
  }
  toggle.textContent = narrow.matches && active() ? "Back to viewer" : "✦ AI Assisted Creation";
  if (active()) panel(openId ? "chat" : "projects");
  fitViewport();
  splitKey = narrow.matches ? "ai-mobile-split" : "ai-split";
  split(Number(localStorage.getItem(splitKey)) || (narrow.matches ? 40 : 55));
}

let splitKey: string;

function split(percent: number) {
  const kept = Math.max(MIN_SPLIT, Math.min(MAX_SPLIT, percent));
  document.body.style.setProperty("--split", `${kept}%`);
  divider.setAttribute("aria-valuenow", String(Math.round(kept)));
  localStorage.setItem(splitKey, String(kept));
}

function listen() {
  toggle.addEventListener("click", () => {
    if (active()) leave();
    else enter();
    layout();
  });
  narrow.addEventListener("change", layout);
  window.visualViewport?.addEventListener("resize", fitViewport);
  window.visualViewport?.addEventListener("scroll", fitViewport);
  mobileModel.addEventListener("click", openSetup);
  back.addEventListener("click", () => panel(document.body.dataset.panel === "projects" ? "chat" : "projects"));
  for (const button of panels.querySelectorAll("button")) {
    button.addEventListener("click", () => {
      const name = button.dataset.panel;
      if (name === "view" || name === "versions") panel(name);
      else {
        if (document.body.dataset.panel === "chat") split(40);
        panel("chat");
      }
    });
  }
  divider.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    divider.setPointerCapture(event.pointerId);
  });
  divider.addEventListener("pointermove", (event) => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    const top = narrow.matches ? element("ai-mobile").getBoundingClientRect().bottom : 0;
    split((100 * (event.clientY - top)) / document.body.clientHeight);
  });
  divider.addEventListener("keydown", (event) => {
    const step = { ArrowUp: -2, ArrowDown: 2 }[event.key];
    if (!step) return;
    event.preventDefault();
    split(Number(divider.getAttribute("aria-valuenow")) + step);
  });
  newForm.addEventListener("submit", (event) => {
    event.preventDefault();
    create().catch(fail);
  });
  restoreButton.addEventListener("click", restore);
  modelButton.addEventListener("click", openSetup);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    send();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    send();
  });
  input.addEventListener("paste", (event) => attach(event.clipboardData?.files ?? []));
  stopButton.addEventListener("click", () => {
    if (openId) call(`${route(openId)}/stop`, "POST").catch(fail);
  });
  fileInput.addEventListener("change", () => {
    attach(fileInput.files!);
    fileInput.value = "";
  });
  document.addEventListener("drop", (event) => {
    if (active()) attach(event.dataTransfer?.files ?? []);
  });
}

function showModel({ settings, models }: AiState) {
  const model = models.find((m) => m.provider === settings.provider && m.id === settings.model);
  modelButton.textContent = model ? model.name : "Set up a model";
  modelButton.classList.toggle("needed", !model);
  mobileModel.textContent = model ? "Models" : "Set up model";
}

/** Offer AI mode, if the server has it. */
export async function startAi(from: Viewer) {
  setTpProviders({
    ai: () =>
      active() && project && shown !== undefined
        ? { kind: "ai", carId: project.car, projectId: project.id, version: shown }
        : undefined,
  });
  refreshTp();
  const response = await fetch("/api/ai/state").catch(() => undefined);
  if (!response || response.status === 404) return;
  if (!response.ok) {
    // The server has AI mode but will not offer it here: say why instead of hiding it.
    const { error } = await response.json().catch(() => ({}));
    toggle.title = `AI mode is unavailable: ${error ?? `${response.status} ${response.statusText}`}`;
    toggle.disabled = true;
    toggle.hidden = false;
    return;
  }
  const state: AiState = await response.json();
  viewer = from;
  newCar.replaceChildren(...viewer.cars.map((car) => new Option(car.name, car.id)));
  newCar.value = carSelect.value;
  startSetup(state, showModel);
  listen();
  toggle.hidden = false;
  if (localStorage.getItem("ai-mode")) enter();
  layout();
}
