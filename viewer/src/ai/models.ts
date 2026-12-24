/** Settings, API keys and logins, all kept in <ai dir>/agent. Keys go in and never come out. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AuthEvent, AuthPrompt, Model } from "@earendil-works/pi-ai";
import { bedrockProviderModule } from "@earendil-works/pi-ai/bedrock-provider";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { setBedrockProviderModule } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { HttpError } from "../web/http.ts";
import type { AiState, LoginEvent, Settings } from "./api.ts";
import { readJson, writeJson } from "./projects.ts";

// A compiled binary cannot load these lazily, so they are linked in, as pi's own binary does.
registerBunOAuthFlows();
setBedrockProviderModule(bedrockProviderModule);

const THINKING = ["off", "low", "medium", "high"];
const LOGIN_MS = 15 * 60 * 1000;

export interface Chosen {
  model: Model<Api>;
  thinking: Settings["thinking"];
}

interface Login {
  provider: string;
  abort: AbortController;
  events: LoginEvent[];
  listeners: Set<(event: LoginEvent) => void>;
  answer?: (value: string) => void;
}

export class Models {
  private logins = new Map<string, Login>();

  private constructor(readonly dir: string, readonly runtime: ModelRuntime) {}

  static async create(dir: string): Promise<Models> {
    return new Models(dir, await ModelRuntime.create({
      authPath: join(dir, "auth.json"),
      modelsPath: join(dir, "models.json"),
      modelsStorePath: join(dir, "models-store.json"),
      allowModelNetwork: false,
    }));
  }

  async settings(): Promise<Settings> {
    const saved = await readJson<Partial<Settings>>(join(this.dir, "irpaint.json"));
    return { provider: null, model: null, thinking: "medium", customerId: "", ...saved };
  }

  async change(changes: Partial<Settings>) {
    const next = await this.settings();
    for (const key of ["provider", "model"] as const) {
      const value = changes[key];
      if (value === undefined) continue;
      if (value !== null && typeof value !== "string") throw new HttpError(400, `bad ${key}`);
      next[key] = value;
    }
    if (changes.thinking !== undefined) {
      if (!THINKING.includes(changes.thinking)) throw new HttpError(400, "bad thinking level");
      next.thinking = changes.thinking;
    }
    if (changes.customerId !== undefined) {
      if (typeof changes.customerId !== "string" || !/^\d{0,12}$/.test(changes.customerId))
        throw new HttpError(400, "the customer ID is a number");
      next.customerId = changes.customerId;
    }
    await writeJson(join(this.dir, "irpaint.json"), next);
  }

  private async available() {
    return (await this.runtime.getAvailable()).filter((m) => m.input.includes("image"));
  }

  /** Providers whose credentials are kept here, so can be removed here. */
  private stored(): string[] {
    return Object.keys(this.json("auth.json") ?? {});
  }

  private json(name: string, reviver?: (key: string, value: unknown) => unknown): object | undefined {
    try {
      return JSON.parse(readFileSync(join(this.dir, name), "utf8"), reviver);
    } catch {
      return undefined; // absent, or not ours to complain about
    }
  }

  async state(): Promise<AiState> {
    const stored = this.stored();
    const providers = await Promise.all(this.runtime.getProviders().map(async (p) => ({
      id: p.id,
      name: p.name,
      configured: !!(await this.runtime.checkAuth(p.id).catch(() => undefined)),
      stored: stored.includes(p.id),
      apiKey: !!p.auth.apiKey?.login,
      login: !!p.auth.oauth,
    })));
    const models = (await this.available()).map((m) => ({ provider: m.provider, id: m.id, name: m.name }));
    return { settings: await this.settings(), providers, models };
  }

  /** The model the user picked. Never a default, so nothing is sent to a provider they did not choose. */
  async chosen(): Promise<Chosen> {
    const { provider, model, thinking } = await this.settings();
    if (!provider || !model) throw new HttpError(400, "choose a model in the settings first");
    const found = (await this.available()).find((m) => m.provider === provider && m.id === model);
    if (!found) throw new HttpError(400, "the chosen model is not available: pick another in the settings");
    return { model: found, thinking };
  }

  private provider(id: string) {
    const found = this.runtime.getProvider(id);
    if (!found) throw new HttpError(404, `unknown provider ${id}`);
    return found;
  }

  async setKey(id: string, key: unknown) {
    if (typeof key !== "string" || !key.trim()) throw new HttpError(400, "missing apiKey");
    if (!this.provider(id).auth.apiKey?.login) throw new HttpError(400, `${id} does not take an API key`);
    await this.runtime.login(id, "api_key", {
      notify: () => {},
      prompt: async (prompt) => {
        if (prompt.type === "secret") return key.trim();
        if (prompt.type === "select") return prompt.default ?? prompt.options[0].id;
        throw new HttpError(400, `${id} asks for more than a key: use its login`);
      },
    });
  }

  async removeKey(id: string) {
    this.provider(id);
    if (!this.stored().includes(id))
      throw new HttpError(400, `${id} is set up by the environment or models.json: remove its key there`);
    await this.runtime.logout(id);
  }

  /** Every secret known here, stored or from the environment, so that none is passed on. */
  secrets(): string[] {
    const found: string[] = [];
    const add = (value: unknown) => {
      if (typeof value === "string" && value.length >= 8) found.push(value);
    };
    for (const [name, value] of Object.entries(process.env))
      if (/(KEY|TOKEN|SECRET|PASSWORD)$/i.test(name)) add(value);
    const collect = (key: string, value: unknown) => {
      // In models.json a key may instead name the variable that holds it.
      if (["key", "access", "refresh", "apiKey", "Authorization", "x-api-key"].includes(key))
        add(typeof value === "string" ? process.env[value] ?? value : value);
      return value;
    };
    this.json("auth.json", collect);
    this.json("models.json", collect);
    return found;
  }

  redact(text: string, secrets = this.secrets()): string {
    for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
    return text;
  }

  startLogin(providerId: unknown): string {
    if (typeof providerId !== "string") throw new HttpError(400, "missing provider");
    const provider = this.provider(providerId);
    const type = provider.auth.oauth ? "oauth" : provider.auth.apiKey?.login ? "api_key" : undefined;
    if (!type) throw new HttpError(400, `${providerId} has no login`);
    // Flows that listen for the browser's redirect share a port, so only one per provider.
    for (const [id, login] of this.logins) if (login.provider === providerId) this.cancelLogin(id);
    const id = crypto.randomUUID();
    const login: Login = { provider: providerId, abort: new AbortController(), events: [], listeners: new Set() };
    this.logins.set(id, login);
    const emit = (event: LoginEvent) => {
      login.events.push(event);
      for (const listener of login.listeners) listener(event);
    };
    const timer = setTimeout(() => this.cancelLogin(id), LOGIN_MS);
    timer.unref();
    this.runtime.login(providerId, type, {
      signal: login.abort.signal,
      notify: (event) => emit(loginEvent(event)),
      prompt: (prompt: AuthPrompt) => {
        const { promise, resolve, reject } = Promise.withResolvers<string>();
        const signal = prompt.signal ? AbortSignal.any([prompt.signal, login.abort.signal]) : login.abort.signal;
        signal.addEventListener("abort", () => reject(new Error("login cancelled")), { once: true });
        login.answer = resolve;
        emit({ type: "prompt", message: prompt.message, ...(prompt.type === "select" && {
          options: prompt.options.map(({ id, label }) => ({ id, label })),
        }) });
        return promise;
      },
    }).then(
      () => emit({ type: "done" }),
      (error) => emit({ type: "error", message: this.redact(error.message) }),
    ).finally(() => clearTimeout(timer));
    return id;
  }

  private login(id: string) {
    const found = this.logins.get(id);
    if (!found) throw new HttpError(404, "no such login");
    return found;
  }

  /** Past events at once, then each new one; returns how to stop. */
  watchLogin(id: string, send: (event: LoginEvent) => void) {
    const login = this.login(id);
    for (const event of login.events) send(event);
    login.listeners.add(send);
    return () => void login.listeners.delete(send);
  }

  answerLogin(id: string, value: unknown) {
    const login = this.login(id);
    if (typeof value !== "string" || !login.answer) throw new HttpError(400, "nothing to answer");
    login.answer(value);
    login.answer = undefined;
  }

  cancelLogin(id: string) {
    this.login(id).abort.abort();
    this.logins.delete(id);
  }

  close() {
    for (const id of this.logins.keys()) this.cancelLogin(id);
  }
}

function loginEvent(event: AuthEvent): LoginEvent {
  if (event.type === "auth_url") return { type: "url", url: event.url, instructions: event.instructions };
  if (event.type === "device_code")
    return { type: "url", url: event.verificationUri, instructions: `Enter the code ${event.userCode}` };
  if (event.type === "info")
    return { type: "progress", message: [event.message, ...(event.links ?? []).map((l) => l.url)].join("\n") };
  return { type: "progress", message: event.message };
}
