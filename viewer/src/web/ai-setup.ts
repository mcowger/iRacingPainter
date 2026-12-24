/** The model setup dialog: provider keys and endpoints, the model, thinking and the customer ID. */
import type { AiState, Settings } from "../ai/api.ts";
import { call, element, get, node } from "./ai-common.ts";

const dialog = element<HTMLDialogElement>("ai-setup");
const modelSelect = element<HTMLSelectElement>("ai-model");
const imageSelect = element<HTMLSelectElement>("ai-image-model");
const thinkingSelect = element<HTMLSelectElement>("ai-thinking");
const customerInput = element<HTMLInputElement>("ai-customer");
const providerList = element("ai-providers");
const searchInput = element<HTMLInputElement>("ai-search-key");
const errorLine = element("ai-setup-error");

let state: AiState;
let changed: (state: AiState) => void = () => {};

const fail = (error: unknown) => (errorLine.textContent = (error as Error).message);

/** Run a request that answers with the new state, and show it. */
async function update(path: string, method: string, body?: unknown) {
  errorLine.textContent = "";
  try {
    render(await (await call(path, method, body)).json());
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

const save = (settings: Partial<Settings>) => update("settings", "PUT", settings);

function provider({ id, name, configured, apiKey }: AiState["providers"][number]) {
  const path = `auth/${encodeURIComponent(id)}`;
  const body = node("div", { className: "provider" });
  const saved = state.settings.endpoints[id];
  const key = apiKey ? node("input", { type: "password", placeholder: "API key", autocomplete: "off" }) : undefined;
  key?.setAttribute("aria-label", `${name} API key`);
  const override = node("input", { type: "checkbox", id: `ai-override-${id}`, checked: !!saved?.on });
  const caption = node("label", { htmlFor: override.id }, "Override endpoint");
  const url = node("input", {
    type: "text",
    placeholder: "Endpoint",
    autocomplete: "off",
    spellcheck: false,
    value: saved?.url ?? "",
  });
  url.setAttribute("aria-label", `${name} endpoint host or URL`);
  const show = () => {
    url.hidden = !override.checked;
    caption.hidden = override.checked;
    url.required = override.checked;
  };
  override.addEventListener("change", show);
  show();
  const row = node("div", { className: "row" }, override, caption, url, node("button", {}, "Save"));
  const form = node("form", { className: "credentials" }, ...(key ? [key] : []), row);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const apiKeyValue = key?.value;
    const endpoints = { [id]: { url: url.value, on: override.checked } };
    if ((await save({ endpoints })) && apiKeyValue) await update(path, "PUT", { apiKey: apiKeyValue });
  });
  body.append(form);
  const summary = node("summary", {}, name, configured ? node("span", { className: "ok" }, " ✓ set up") : "");
  return node("details", {}, summary, body);
}

/** The models grouped by provider, after a first option that stands for none. */
function fill(
  select: HTMLSelectElement,
  models: AiState["models"],
  provider: string | null,
  id: string | null,
  none: string,
) {
  const groups = new Map<string, HTMLOptGroupElement>();
  const options = models.map((model, i) => {
    let group = groups.get(model.provider);
    if (!group) {
      const label = state.providers.find((p) => p.id === model.provider)?.name ?? model.provider;
      groups.set(model.provider, (group = node("optgroup", { label })));
    }
    group.append(new Option(model.name, String(i)));
    return group;
  });
  const chosen = models.findIndex((m) => m.provider === provider && m.id === id);
  select.replaceChildren(new Option(none, ""), ...new Set(options));
  select.value = chosen < 0 ? "" : String(chosen);
  return chosen >= 0;
}

function render(next: AiState) {
  state = next;
  const { settings, models, imageModels, providers } = state;
  fill(
    modelSelect,
    models,
    settings.provider,
    settings.model,
    models.length ? "Choose a model" : "Set up a provider first",
  );
  const { imageProvider, imageModel } = settings;
  // A saved model that is gone stays selected, so that choosing None is a change that clears it.
  if (!fill(imageSelect, imageModels, imageProvider, imageModel, "None") && imageModel) {
    imageSelect.add(new Option(`${imageModel} (not available)`, "gone"));
    imageSelect.value = "gone";
  }
  thinkingSelect.value = settings.thinking;
  element("ai-search-set").hidden = !state.searchKey;
  if (document.activeElement !== customerInput) customerInput.value = settings.customerId;
  const open = new Set([...providerList.querySelectorAll("details[open]")].map((d) => (d as HTMLElement).dataset.id));
  providerList.replaceChildren(
    ...providers
      .filter((p) => p.apiKey || p.configured) // the rest only offer a login, which the page does not do
      .sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name))
      .map((p) => {
        const made = provider(p);
        made.dataset.id = p.id;
        made.open = open.has(p.id);
        return made;
      }),
  );
  changed(state);
}

modelSelect.addEventListener("change", () => {
  const model = state.models[Number(modelSelect.value)];
  if (modelSelect.value) save({ provider: model.provider, model: model.id });
});
imageSelect.addEventListener("change", () => {
  const model = imageSelect.value ? state.imageModels[Number(imageSelect.value)] : undefined;
  save({ imageProvider: model?.provider ?? null, imageModel: model?.id ?? null });
});
thinkingSelect.addEventListener("change", () => save({ thinking: thinkingSelect.value as Settings["thinking"] }));
customerInput.addEventListener("change", () => save({ customerId: customerInput.value.trim() }));
element("ai-search").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (await update("search", "PUT", { apiKey: searchInput.value })) searchInput.value = "";
});
element("ai-setup-close").addEventListener("click", () => dialog.close());

export function startSetup(initial: AiState, listener: (state: AiState) => void) {
  changed = listener;
  render(initial);
}

export function openSetup() {
  errorLine.textContent = "";
  dialog.showModal();
  get<AiState>("state").then(render, fail);
}
