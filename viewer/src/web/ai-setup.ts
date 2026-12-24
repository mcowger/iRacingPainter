/** The model setup dialog: provider keys and logins, the model, thinking and the customer ID. */
import type { AiState, LoginEvent, Settings } from "../ai/api.ts";
import { call, element, get, node } from "./ai-common.ts";

const dialog = element<HTMLDialogElement>("ai-setup");
const modelSelect = element<HTMLSelectElement>("ai-model");
const thinkingSelect = element<HTMLSelectElement>("ai-thinking");
const customerInput = element<HTMLInputElement>("ai-customer");
const providerList = element("ai-providers");
const loginBox = element("ai-login");
const errorLine = element("ai-setup-error");

let state: AiState;
let changed: (state: AiState) => void = () => {};
let login: { id: string; events: EventSource } | undefined;
let attempt = 0;

const fail = (error: unknown) => (errorLine.textContent = (error as Error).message);

/** Run a request that answers with the new state, and show it. */
async function update(path: string, method: string, body?: unknown) {
  errorLine.textContent = "";
  try {
    render(await (await call(path, method, body)).json());
  } catch (error) {
    fail(error);
  }
}

const save = (settings: Partial<Settings>) => update("settings", "PUT", settings);

function provider({ id, name, configured, stored, apiKey, login: canLogin }: AiState["providers"][number]) {
  const path = `auth/${encodeURIComponent(id)}`;
  const body = node("div", { className: "provider" });
  if (apiKey) {
    const key = node("input", { type: "password", placeholder: "API key", autocomplete: "off", required: true });
    key.setAttribute("aria-label", `${name} API key`);
    const form = node("form", {}, key, node("button", {}, "Save key"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      update(path, "PUT", { apiKey: key.value });
    });
    body.append(form);
  }
  const buttons = node("div", { className: "row" });
  if (canLogin) {
    const start = node("button", { type: "button" }, "Log in");
    start.addEventListener("click", () => logIn(id, name));
    buttons.append(start);
  }
  if (stored) {
    const remove = node("button", { type: "button" }, "Remove credentials");
    remove.addEventListener("click", () => update(path, "DELETE"));
    buttons.append(remove);
  }
  body.append(buttons);
  const summary = node("summary", {}, name, configured ? node("span", { className: "ok" }, " ✓ set up") : "");
  return node("details", {}, summary, body);
}

function render(next: AiState) {
  state = next;
  const { settings, models, providers } = state;
  const groups = new Map<string, HTMLOptGroupElement>();
  const options = models.map((model, i) => {
    let group = groups.get(model.provider);
    if (!group) {
      const label = providers.find((p) => p.id === model.provider)?.name ?? model.provider;
      groups.set(model.provider, (group = node("optgroup", { label })));
    }
    group.append(new Option(model.name, String(i)));
    return group;
  });
  const chosen = models.findIndex((m) => m.provider === settings.provider && m.id === settings.model);
  modelSelect.replaceChildren(
    new Option(models.length ? "Choose a model" : "Set up a provider first", ""), ...new Set(options));
  modelSelect.value = chosen < 0 ? "" : String(chosen);
  thinkingSelect.value = settings.thinking;
  if (document.activeElement !== customerInput) customerInput.value = settings.customerId;
  const open = new Set([...providerList.querySelectorAll("details[open]")].map((d) => (d as HTMLElement).dataset.id));
  providerList.replaceChildren(...[...providers]
    .sort((a, b) => Number(b.configured) - Number(a.configured) || a.name.localeCompare(b.name))
    .map((p) => {
      const made = provider(p);
      made.dataset.id = p.id;
      made.open = open.has(p.id);
      return made;
    }));
  changed(state);
}

function endLogin(cancel: boolean) {
  attempt++;
  loginBox.hidden = true;
  if (!login) return;
  login.events.close();
  if (cancel) call(`login/${encodeURIComponent(login.id)}`, "DELETE").catch(() => {});
  login = undefined;
}

async function logIn(providerId: string, name: string) {
  endLogin(true);
  const mine = attempt;
  errorLine.textContent = "";
  const steps = node("div");
  const cancel = node("button", { type: "button" }, "Cancel");
  cancel.addEventListener("click", () => endLogin(true));
  loginBox.replaceChildren(node("h4", {}, `Log in to ${name}`), steps, cancel);
  loginBox.hidden = false;
  try {
    const { id } = await (await call("login", "POST", { provider: providerId })).json();
    if (mine !== attempt) return void call(`login/${encodeURIComponent(id)}`, "DELETE").catch(() => {});
    const events = new EventSource(`/api/ai/login/${encodeURIComponent(id)}/events`);
    login = { id, events };
    const status = node("p", { className: "hint", role: "status" });
    steps.append(status);
    const answer = (value: string, form: HTMLElement) => {
      form.remove();
      call(`login/${encodeURIComponent(id)}/answer`, "POST", { value }).catch(fail);
    };
    events.onmessage = ({ data }) => {
      const event = JSON.parse(data) as LoginEvent;
      if (event.type === "url") {
        const link = node("a", { textContent: event.url, target: "_blank", rel: "noopener noreferrer" });
        if (/^https?:\/\//i.test(event.url)) link.href = event.url;
        steps.append(node("p", {}, "Open this page: ", link));
        if (event.instructions) steps.append(node("p", {}, event.instructions));
      } else if (event.type === "progress") status.textContent = event.message;
      else if (event.type === "prompt") {
        const form = node("form", { className: event.options ? "choices" : "" });
        if (event.options)
          form.append(...event.options.map((option) => {
            const button = node("button", { type: "button" }, option.label);
            button.addEventListener("click", () => answer(option.id, form.parentElement!));
            return button;
          }));
        else {
          const input = node("input", { type: "text", autocomplete: "off", spellcheck: false });
          input.setAttribute("aria-label", event.message);
          form.append(input, node("button", {}, "Send"));
          form.addEventListener("submit", (submitted) => {
            submitted.preventDefault();
            answer(input.value, form.parentElement!);
          });
        }
        steps.append(node("div", {}, node("p", {}, event.message), form));
      } else if (event.type === "done") {
        endLogin(false);
        get<AiState>("state").then(render, fail);
      } else {
        endLogin(false);
        errorLine.textContent = event.message;
      }
    };
    events.onerror = () => {
      if (events.readyState !== EventSource.CLOSED) return;
      endLogin(false);
      errorLine.textContent = "The login was interrupted.";
    };
  } catch (error) {
    if (mine !== attempt) return;
    endLogin(false);
    fail(error);
  }
}

modelSelect.addEventListener("change", () => {
  const model = state.models[Number(modelSelect.value)];
  if (modelSelect.value) save({ provider: model.provider, model: model.id });
});
thinkingSelect.addEventListener("change", () => save({ thinking: thinkingSelect.value as Settings["thinking"] }));
customerInput.addEventListener("change", () => save({ customerId: customerInput.value.trim() }));
element("ai-setup-close").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => endLogin(true));

export function startSetup(initial: AiState, listener: (state: AiState) => void) {
  changed = listener;
  render(initial);
}

export function openSetup() {
  errorLine.textContent = "";
  dialog.showModal();
  get<AiState>("state").then(render, fail);
}
