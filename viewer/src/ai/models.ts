/** Settings, API keys and endpoints, all kept in <ai dir>/agent. Keys go in and never come out. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  Api,
  AuthInteraction,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  Model,
} from "@earendil-works/pi-ai";
import { bedrockProviderModule } from "@earendil-works/pi-ai/bedrock-provider";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { setBedrockProviderModule } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { HttpError } from "../web/http.ts";
import type { AiState, Settings } from "./api.ts";
import { readJson, writeJson } from "./projects.ts";

// A compiled binary cannot load these lazily, so they are linked in, as pi's own binary does.
registerBunOAuthFlows();
setBedrockProviderModule(bedrockProviderModule);

const THINKING = ["off", "low", "medium", "high"];
const subscriptions: Record<string, string> = {
  anthropic: "Claude Pro / Max",
  openai: "ChatGPT",
  "openai-codex": "Codex via ChatGPT",
};

export interface Chosen {
  model: Model<Api>;
  thinking: Settings["thinking"];
  image?: ImageModel<ImageApi>;
}

export class Models {
  private constructor(
    readonly dir: string,
    readonly runtime: ModelRuntime,
  ) {}

  static async create(dir: string): Promise<Models> {
    return new Models(
      dir,
      await ModelRuntime.create({
        authPath: join(dir, "auth.json"),
        modelsPath: join(dir, "models.json"),
        modelsStorePath: join(dir, "models-store.json"),
        allowModelNetwork: false,
      }),
    );
  }

  async settings(): Promise<Settings> {
    const saved = await readJson<Partial<Settings>>(join(this.dir, "irpaint.json"));
    return {
      provider: null,
      model: null,
      thinking: "medium",
      imageProvider: null,
      imageModel: null,
      customerId: "",
      endpoints: {},
      ...saved,
    };
  }

  async change(changes: Partial<Settings>) {
    const next = await this.settings();
    for (const key of ["provider", "model", "imageProvider", "imageModel"] as const) {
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
    for (const [id, value] of Object.entries(changes.endpoints ?? {})) {
      this.provider(id);
      const url = typeof value?.url === "string" ? value.url.trim() : undefined;
      const on = value?.on;
      if (url === undefined || typeof on !== "boolean" || (on && !endpointUrl(url)))
        throw new HttpError(400, "bad endpoint");
      if (url) next.endpoints[id] = { url, on };
      else delete next.endpoints[id];
    }
    await writeJson(join(this.dir, "irpaint.json"), next);
  }

  private async available() {
    return (await this.runtime.getAvailable()).filter((m) => m.input.includes("image"));
  }

  private json(name: string, reviver?: (key: string, value: unknown) => unknown): object | undefined {
    try {
      return JSON.parse(readFileSync(join(this.dir, name), "utf8"), reviver);
    } catch {
      return undefined; // absent, or not ours to complain about
    }
  }

  async state(): Promise<AiState> {
    const providers = await Promise.all(
      this.runtime.getProviders().map(async (p) => ({
        id: p.id,
        name: p.name,
        configured: !!(await this.runtime.checkAuth(p.id).catch(() => undefined)),
        apiKey: !!p.auth.apiKey?.login,
        subscription: p.auth.oauth && subscriptions[p.id],
        signedIn: this.runtime.isUsingOAuth(p.id),
      })),
    );
    const models = (await this.available()).map((m) => ({ provider: m.provider, id: m.id, name: m.name }));
    const imageModels = (await this.runtime.getAvailableOfType("image")).map((m) => ({
      provider: m.provider,
      id: m.id,
      name: m.name,
    }));
    return { settings: await this.settings(), providers, models, imageModels, searchKey: !!this.searchKey() };
  }

  /** The model the user picked. Never a default, so nothing is sent to a provider they did not choose. */
  async chosen(): Promise<Chosen> {
    const { provider, model, thinking } = await this.settings();
    if (!provider || !model) throw new HttpError(400, "choose a model in the settings first");
    const found = (await this.available()).find((m) => m.provider === provider && m.id === model);
    if (!found) throw new HttpError(400, "the chosen model is not available: pick another in the settings");
    return { model: await this.redirected(found), thinking, image: await this.imageModel() };
  }

  /** The image model the user picked. One that is gone is left out, as the chat works without it. */
  private async imageModel(): Promise<ImageModel<ImageApi> | undefined> {
    const { imageProvider, imageModel } = await this.settings();
    if (!imageProvider || !imageModel) return;
    const available = await this.runtime.getAvailableOfType("image", imageProvider);
    const found = available.find((m) => m.id === imageModel);
    return found && this.redirected(found);
  }

  async generateImages(context: ImagesContext, options: ImagesOptions) {
    const model = await this.imageModel();
    if (!model) throw new Error("the image model is not available: the user can pick one under Model setup");
    if (!model.input.includes("image") && context.input.some((part) => part.type === "image"))
      throw new Error(`${model.name} takes no reference images: call again without them`);
    return this.runtime.generateImages(model, context, options);
  }

  /** The model at the endpoint that overrides its provider's, if one does. */
  private async redirected<T extends { provider: string; baseUrl: string }>(model: T): Promise<T> {
    const endpoint = (await this.settings()).endpoints[model.provider];
    return endpoint?.on && !this.runtime.isUsingOAuth(model.provider)
      ? { ...model, baseUrl: redirect(model.baseUrl, endpoint.url) }
      : model;
  }

  private provider(id: string) {
    const found = this.runtime.getProvider(id);
    if (!found) throw new HttpError(404, `unknown provider ${id}`);
    return found;
  }

  async signIn(id: string, interaction: AuthInteraction) {
    if (!this.provider(id).auth.oauth || !Object.hasOwn(subscriptions, id))
      throw new HttpError(400, "This provider doesn't support subscription sign-in");
    const path = join(this.dir, "device.json");
    let device = await readJson<{ id: string }>(path);
    if (!device) {
      device = { id: crypto.randomUUID() };
      await writeJson(path, device);
    }
    const deviceId = device.id;
    await this.runtime.login(id, "oauth", interaction, { agentName: "irpaint", getDeviceId: () => deviceId });
  }

  async signOut(id: string) {
    if (!Object.hasOwn(subscriptions, id) || !this.runtime.isUsingOAuth(id)) throw new HttpError(400, "Not signed in");
    await this.runtime.logout(id);
  }

  async setKey(id: string, key: unknown) {
    if (typeof key !== "string" || !key.trim()) throw new HttpError(400, "missing apiKey");
    if (!this.provider(id).auth.apiKey?.login) throw new HttpError(400, `${id} does not take an API key`);
    await this.runtime.login(id, "api_key", {
      notify: () => {},
      prompt: async (prompt) => {
        if (prompt.type === "secret") return key.trim();
        if (prompt.type === "select") return prompt.default ?? prompt.options[0].id;
        throw new HttpError(400, `${id} needs more than an API key`);
      },
    });
  }

  /** The web search key: the saved one, else TAVILY_API_KEY. Without either, search is keyless. */
  searchKey(): string | undefined {
    const saved = this.json("tavily.json") as { apiKey?: string } | undefined;
    return saved?.apiKey || process.env.TAVILY_API_KEY || undefined;
  }

  /** An empty key forgets the saved one. */
  async setSearchKey(key: unknown) {
    if (typeof key !== "string") throw new HttpError(400, "missing apiKey");
    await writeJson(join(this.dir, "tavily.json"), { apiKey: key.trim() }, 0o600);
  }

  /** Every secret known here, stored or from the environment, so that none is passed on. */
  secrets(): string[] {
    const found: string[] = [];
    const add = (value: unknown) => {
      if (typeof value === "string" && value.length >= 8) found.push(value);
    };
    for (const [name, value] of Object.entries(process.env)) if (/(KEY|TOKEN|SECRET|PASSWORD)$/i.test(name)) add(value);
    const collect = (key: string, value: unknown) => {
      // In models.json a key may instead name the variable that holds it.
      if (["key", "access", "refresh", "apiKey", "Authorization", "x-api-key"].includes(key))
        add(typeof value === "string" ? (process.env[value] ?? value) : value);
      return value;
    };
    this.json("auth.json", collect);
    this.json("models.json", collect);
    this.json("tavily.json", collect);
    return found;
  }

  redact(text: string, secrets = this.secrets()): string {
    for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
    return text;
  }
}

/** A bare host is taken as https. */
function endpointUrl(endpoint: string): URL | null {
  return URL.parse(/^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`);
}

/** An endpoint with a path replaces the base URL; a bare host keeps the provider's path, placeholders and all. */
function redirect(baseUrl: string, endpoint: string): string {
  const to = endpointUrl(endpoint)!;
  if (to.pathname !== "/") return to.href.replace(/\/$/, "");
  const path = baseUrl.replace(/^[a-z]+:\/\/[^/]*/i, "").replace(/\/$/, "");
  return to.origin + path;
}
