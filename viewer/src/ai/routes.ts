/** The /api/ai routes of api.ts. */
import { mkdir } from "node:fs/promises";
import { isIP } from "node:net";
import { extname, join, resolve } from "node:path";
import type { Engine, EngineEnv } from "../livery/types.ts";
import { HttpError, pixels, specPixels } from "../web/http.ts";
import { Agents } from "./agent.ts";
import type { Project, ProjectSummary } from "./api.ts";
import { Models } from "./models.ts";
import { MAX_UPLOAD_IMAGE, type Meta, Projects } from "./projects.ts";

const HEARTBEAT_MS = 5000; // well under the server's idleTimeout
// Only images are shown by the browser: the agent can write any file, and none may run as a page here.
const IMAGES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
};

export interface AiOptions {
  dir: string;
  engine: Engine;
  env: (cache: string) => EngineEnv;
  hasCar: (id: string) => boolean;
  hosts?: string; // IRPAINT_AI_HOSTS
  stallMs?: number; // abort a reply that goes silent for this long
}

/** Refuse other sites' pages, including ones that reach this server through a DNS name of their own. */
function guard(request: Request, url: URL, hosts: string[]) {
  const name = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!isIP(name) && name !== "localhost" && !name.endsWith(".localhost") && !hosts.includes(name))
    throw new HttpError(403, "unexpected Host header: list this name in IRPAINT_AI_HOSTS to allow it");
  const origin = request.headers.get("origin");
  if (origin === null) return;
  const from = URL.parse(origin);
  if (!from || from.host !== URL.parse(`${from.protocol}//${request.headers.get("host") ?? url.host}`)?.host)
    throw new HttpError(403, "cross-origin request");
}

function events(request: Request, watch: (send: (data: unknown) => void) => () => void): Response {
  let stop = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const unwatch = watch((data) => controller.enqueue(`data: ${JSON.stringify(data)}\n\n`));
      const heartbeat = setInterval(() => controller.enqueue(": keep-alive\n\n"), HEARTBEAT_MS);
      controller.enqueue(": open\n\n");
      stop = () => {
        stop = () => {};
        clearInterval(heartbeat);
        unwatch();
      };
      request.signal.addEventListener("abort", () => stop());
    },
    cancel: () => stop(),
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const value = await request.json().catch(() => null);
  if (!value || typeof value !== "object") throw new HttpError(400, "expected a JSON object");
  return value as Record<string, unknown>;
}

const none = () => new Response(null, { status: 204 });

export interface Ai {
  /** Errors come back as {error} responses. */
  handle(request: Request, url?: URL): Promise<Response>;
  /** Stop every run and its child processes. */
  close(): Promise<void>;
}

export async function createAi(options: AiOptions): Promise<Ai> {
  const dir = resolve(options.dir);
  await Promise.all(["projects", "cache", "agent", "skills"].map((f) => mkdir(join(dir, f), { recursive: true })));
  // pi puts the tools it downloads, and anything else of its own, here and not in the user's ~/.pi.
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  const projects = new Projects(join(dir, "projects"));
  const models = await Models.create(join(dir, "agent"));
  const agents = new Agents({
    dir, projects, models, engine: options.engine, env: () => options.env(join(dir, "cache")),
    stallMs: options.stallMs,
  });
  const hosts = (options.hosts ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

  const summary = (meta: Meta): ProjectSummary => ({ ...meta, running: agents.running(meta.id) });

  async function project(request: Request, url: URL, id: string, parts: string[]): Promise<Response> {
    const meta = await projects.get(id);
    const [action, number, sub] = parts;
    const route = `${request.method} ${action ?? ""}`;
    if (route === "GET ") {
      const full: Project = {
        ...summary(meta),
        uploads: await projects.uploads(id),
        versions: await projects.versions(id),
        ...agents.history(id),
      };
      return Response.json(full);
    }
    if (route === "DELETE ") {
      await agents.forget(id);
      await projects.remove(id);
      return none();
    }
    if (route === "POST uploads") {
      if (Number(request.headers.get("content-length")) > MAX_UPLOAD_IMAGE) throw new HttpError(413, "image is too large");
      const name = await projects.upload(id, url.searchParams.get("name") ?? "", await request.bytes());
      return Response.json({ name });
    }
    if (route === "GET file") {
      const path = await projects.file(id, url.searchParams.get("path"));
      const type = IMAGES[extname(path).toLowerCase()];
      return new Response(Bun.file(path), { headers: {
        "content-type": type ?? "application/octet-stream",
        "x-content-type-options": "nosniff",
        ...(!type && { "content-disposition": "attachment" }),
      } });
    }
    if (route === "GET pixels") {
      const version = await projects.version(id, Number(url.searchParams.get("version")));
      const kind = url.searchParams.get("kind");
      if (kind !== "paint" && kind !== "spec") throw new HttpError(400, "kind is paint or spec");
      const path = await projects.file(id, `versions/${version.n}/${kind === "paint" ? "car" : "car_spec"}.tga`);
      return (kind === "paint" ? pixels : specPixels)(await Bun.file(path).bytes());
    }
    if (route === "POST message") {
      const { text = "", uploads = [] } = await body(request);
      if (typeof text !== "string" || !Array.isArray(uploads) || !uploads.every((u) => typeof u === "string"))
        throw new HttpError(400, "expected {text, uploads}");
      if (!text.trim() && !uploads.length) throw new HttpError(400, "empty message");
      const known = await projects.uploads(id);
      if (!uploads.every((u) => known.includes(u))) throw new HttpError(400, "unknown upload");
      await agents.send(meta, text, uploads);
      return new Response(null, { status: 202 });
    }
    if (route === "POST stop") {
      await agents.stop(id);
      return none();
    }
    if (route === "GET events") return events(request, (send) => agents.watch(id, send));
    if (action === "versions" && /^\d+$/.test(number ?? "")) {
      const n = Number(number);
      if (request.method === "POST" && sub === "restore") {
        if (agents.running(id)) throw new HttpError(409, "stop the agent before restoring a version");
        await projects.restore(id, n);
        return none();
      }
      if (request.method === "GET" && sub === "download") {
        const zip = await projects.zip(id, n, (await models.settings()).customerId);
        const name = `${meta.name.replace(/[^\w.-]+/g, "_")}-v${n}.zip`;
        return new Response(zip as Uint8Array<ArrayBuffer>, { headers: {
          "content-type": "application/zip", "content-disposition": `attachment; filename="${name}"`,
        } });
      }
    }
    throw new HttpError(404, "not found");
  }

  async function route(request: Request, url: URL): Promise<Response> {
    guard(request, url, hosts);
    // As for the server's own writes: other sites cannot send this header without permission, never given.
    if (request.method !== "GET" && !request.headers.has("x-irpaint")) throw new HttpError(403, "missing x-irpaint header");
    const parts = url.pathname.split("/").slice(3).map(decodeURIComponent);
    const [area, id, sub] = parts;
    const { method } = request;
    const state = async () => Response.json(await models.state());
    if (area === "state" && method === "GET") return state();
    if (area === "settings" && method === "PUT") {
      await models.change(await body(request));
      return state();
    }
    if (area === "auth" && id) {
      if (method === "PUT") await models.setKey(id, (await body(request)).apiKey);
      else if (method === "DELETE") await models.removeKey(id);
      else throw new HttpError(405, "method not allowed");
      return state();
    }
    if (area === "login") {
      if (!id && method === "POST") return Response.json({ id: models.startLogin((await body(request)).provider) });
      if (id && sub === "events" && method === "GET") return events(request, (send) => models.watchLogin(id, send));
      if (id && sub === "answer" && method === "POST") {
        models.answerLogin(id, (await body(request)).value);
        return none();
      }
      if (id && !sub && method === "DELETE") {
        models.cancelLogin(id);
        return none();
      }
    }
    if (area === "projects") {
      if (id) return project(request, url, id, parts.slice(2));
      if (method === "GET") return Response.json((await projects.list()).map(summary));
      if (method === "POST") {
        const { name, car } = await body(request);
        if (typeof name !== "string" || !name.trim() || name.length > 100) throw new HttpError(400, "bad name");
        if (typeof car !== "string" || !options.hasCar(car)) throw new HttpError(400, "unknown car");
        return Response.json(summary(await projects.create(name.trim(), car)));
      }
    }
    throw new HttpError(404, "not found");
  }

  return {
    async handle(request, url = new URL(request.url)) {
      try {
        return await route(request, url);
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        const message = models.redact((error as Error).message);
        if (status === 500) console.error(`irpaint: ${message}`);
        return Response.json({ error: message }, { status });
      }
    },
    async close() {
      models.close();
      await agents.close();
    },
  };
}
