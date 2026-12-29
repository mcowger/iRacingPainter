/** AI mode against a fake OpenAI-compatible model and a fake engine. */
import { afterAll, beforeAll, describe, expect, test, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import type { AiState, ChatEntry, LoginState, Project, ProjectEvent } from "../src/ai/api.ts";
import type { Outline } from "../src/ai/artwork.ts";
import { forModel, prunedImages } from "../src/ai/images.ts";
import { Models } from "../src/ai/models.ts";
import { Projects } from "../src/ai/projects.ts";
import { createAi } from "../src/ai/routes.ts";
import * as opentype from "opentype.js";
import { decodePicture } from "../src/livery/lib.ts";
import { decodeImage, encodeImage } from "../src/core/image.ts";
import type { Engine } from "../src/livery/types.ts";

const KEY = "sk-test-SECRET-0123456789";
const scratch = mkdtempSync(join(tmpdir(), "irpaint-ai-"));
const dir = join(scratch, "ai");

const rgb = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 3).fill(120) };
const png = (await encodeImage(rgb, ".png")) as Uint8Array<ArrayBuffer>;
const tga = new Uint8Array(18 + 1024 * 1024 * 3);
tga.set([0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 4, 24, 0x20]);

// describe_car with a number as its layer takes that many milliseconds, standing in for a long tool call.
const slow = { started: 0, stopped: 0 };
const engine: Engine = {
  async describeCar(carId, _env, signal, layer) {
    if (layer) {
      slow.started++;
      await new Promise<void>((done) => {
        setTimeout(done, Number(layer));
        signal?.addEventListener("abort", () => (slow.stopped++, done()));
      });
    }
    return { carId };
  },
  async buildPaint({ out }) {
    mkdirSync(out, { recursive: true });
    const write = (name: string, bytes: Uint8Array) => (writeFileSync(join(out, name), bytes), join(out, name));
    return {
      paint: write("car.tga", tga),
      spec: write("car_spec.tga", tga),
      previews: [write("sheet.png", png)],
      missedOverlay: write("missed.png", png),
      report: { paintable: 1, missed: 0, mirror: { pairs: 0, median: 0, mean: 0, p90: 0 } },
      log: "",
    };
  },
  renderPaint: async ({ out }) => (writeFileSync(out, png), [out]),
  orthoView: async ({ out }) => (writeFileSync(out, png), out),
};

/**
 * The model. The last user text picks what it does: "slow <ms>" calls a tool that takes that long, "tool <name> <json>" calls that
 * tool, "build" writes design.ts and builds it, "stall" stops partway through its reply, anything else is echoed. After a tool result it answers with the user texts it has seen.
 */
type Model = AiState["models"][number];
type Provider = AiState["providers"][number];
/** What the tests read of a request to the model. */
interface Sent {
  role: string;
  content?: string | { type: string; text?: string }[];
}
interface Request {
  messages: Sent[];
  tools: { function: { name: string; parameters: { properties: object; required: string[] } } }[];
}
const requests: Request[] = [];
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as Request;
    requests.push(body);
    const text = (m: Sent) =>
      typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join("");
    const users = body.messages.filter((m) => m.role === "user" && text(m) && !text(m).startsWith("Attached image"));
    const asked: string = text(users.at(-1)!);
    const after = body.messages.slice(body.messages.lastIndexOf(users.at(-1)!) + 1);
    const results = after.filter((m) => m.role === "tool").length;
    const call = (name: string, args: object) => ({
      tool_calls: [
        {
          index: 0,
          id: `call_${crypto.randomUUID()}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    const chunk = (value: object) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "fake", ...value })}\n\n`;
    if (asked === "ponder")
      return new Response(
        chunk({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "hmm" } }] }) +
          chunk({ choices: [{ index: 0, delta: { content: "so" } }] }) +
          chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
          "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    if (asked === "stall") {
      const part = {
        id: "x",
        object: "chat.completion.chunk",
        model: "fake",
        choices: [{ index: 0, delta: { role: "assistant", content: "par" } }],
      };
      return new Response(
        new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`)) }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    let delta: object;
    const tool = /^tool (\w+) (.*)$/s.exec(asked);
    if (tool && !results) delta = call(tool[1], JSON.parse(tool[2]));
    else if (asked.startsWith("slow ") && !results) delta = call("describe_car", { layer: asked.slice(5) });
    else if (asked.split("\n")[0] === "build" && results === 0)
      delta = call("write", { path: "design.ts", content: "// design\n" });
    else if (asked.split("\n")[0] === "build" && results === 1) delta = call("build_paint", {});
    else delta = { content: `heard: ${users.map(text).join(" | ")}` };
    return new Response(
      chunk({ choices: [{ index: 0, delta: { role: "assistant", ...delta } }] }) +
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] }) +
        chunk({
          choices: [],
          usage: asked.startsWith("long ")
            ? { prompt_tokens: 250_000, completion_tokens: 10, total_tokens: 250_010 }
            : { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        }) +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

mkdirSync(join(dir, "skills", "mine"), { recursive: true });
writeFileSync(
  join(dir, "skills", "mine", "SKILL.md"),
  "---\nname: mine\ndescription: A skill the user added.\n---\nText.\n",
);
mkdirSync(join(dir, "agent"), { recursive: true });
writeFileSync(
  join(dir, "agent", "models.json"),
  JSON.stringify({
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${model.port}/v1`,
        api: "openai-completions",
        apiKey: "unused",
        models: [
          { id: "fake", input: ["text", "image"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
          { id: "blind", input: ["text"] },
          { id: "wide", input: ["text", "image"], contextWindow: 1_000_000 },
        ],
      },
    },
  }),
);

const options = {
  dir,
  engine,
  env: (cache: string) => ({ pack: "unused", cache }),
  hasCar: (id: string) => id === "testcar",
  stallMs: 2000,
  imageTimeoutMs: 1000,
};
let ai = await createAi(options);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  maxRequestBodySize: 100 * 1024 * 1024,
  fetch: (r) => ai.handle(r),
});
const base = () => `http://127.0.0.1:${server.port}/api/ai/`;

const call = (path: string, init: RequestInit = {}) => fetch(base() + path, { headers: { "x-irpaint": "1" }, ...init });
const send = (method: string, path: string, value?: unknown) =>
  call(path, { method, body: value === undefined ? undefined : JSON.stringify(value) });
const get = async (id: string) => (await (await call(`projects/${id}`)).json()) as Project;
const create = async (name: string) =>
  ((await (await send("POST", "projects", { name, car: "testcar" })).json()) as Project).id;
const message = async (id: string, text: string, uploads: string[] = []) =>
  expect((await send("POST", `projects/${id}/message`, { text, uploads })).status).toBe(202);

async function until<T>(check: () => T | Promise<T>): Promise<Exclude<T, false | null | undefined>> {
  for (let i = 0; i < 400; i++) {
    const value = await check();
    if (value) return value as Exclude<T, false | null | undefined>;
    await Bun.sleep(25);
  }
  throw new Error("timed out");
}
const idle = (id: string) =>
  until(async () => {
    const project = await get(id);
    return !project.running && project;
  });
const last = (p: Project) => p.transcript.at(-1)!;

beforeAll(async () => {
  expect((await send("PUT", "auth/fake", { apiKey: KEY })).status).toBe(200);
  // The environment may hold keys of real providers; the tests must not reach them.
  expect((await send("PUT", "settings", { provider: "fake", model: "fake" })).status).toBe(200);
});
afterAll(async () => {
  await ai.close();
  server.stop(true);
  model.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

describe("ai", () => {
  test("state lists image models and never the key", async () => {
    const text = await (await call("state")).text();
    expect(text).not.toContain(KEY);
    const state = JSON.parse(text);
    expect(state.models.filter((m: Model) => m.provider === "fake").map((m: Model) => m.id)).toEqual(["fake", "wide"]);
    expect(state.providers.find((p: Provider) => p.id === "fake")!.configured).toBe(true);
  });

  test("subscription sign-in saves credentials, notifies the page and signs out without exposing tokens", async () => {
    const state = async (): Promise<AiState> => (await call("state")).json();
    const providers = (await state()).providers.filter((p) => p.subscription);
    expect(providers.map((p) => p.id).sort()).toEqual(["anthropic", "openai", "openai-codex"]);
    const real = globalThis.fetch;
    const access = "test-access-credential";
    const refresh = "test-refresh-credential";
    const network = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
      if (url.startsWith(base())) return real(url, init);
      if (url.includes("deviceauth/usercode"))
        return Response.json({ device_auth_id: "test-device", user_code: "TEST-CODE", interval: 5 });
      if (url.includes("deviceauth/token")) return new Response(null, { status: 403 });
      if (url === "https://platform.claude.com/v1/oauth/token")
        return Response.json({ access_token: access, refresh_token: refresh, expires_in: 3600 });
      throw new Error("unexpected request");
    }) as typeof fetch);
    const start = async (provider: string) => {
      const { id } = await (await send("POST", `auth/${provider}`)).json();
      const path = `login/${id}`;
      const stream = (await call(path)).body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      const next = async (match: (s: LoginState) => boolean) => {
        for (;;) {
          const split = buffer.indexOf("\n\n");
          if (split < 0) {
            const chunk = await stream.read();
            if (chunk.done) throw new Error("sign-in disconnected");
            buffer += chunk.value;
            continue;
          }
          const line = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          if (!line.startsWith("data: ")) continue;
          expect(line).not.toContain(access);
          expect(line).not.toContain(refresh);
          const event: LoginState = JSON.parse(line.slice(6));
          if (match(event)) return event;
          if (event.done) throw new Error(event.error ?? "unexpected login end");
        }
      };
      const choose = async (label: RegExp) => {
        const { prompt } = await next((e) => !!e.prompt);
        const answer = prompt!.options!.find((o) => label.test(o.label))!.id;
        expect((await send("PUT", path, { step: prompt!.step, answer })).status).toBe(204);
      };
      return { stream, path, next, choose };
    };
    try {
      const claude = await start("anthropic");
      expect((await send("POST", "auth/openai")).status).toBe(409);
      await claude.choose(/copy code/i);
      const screen = await claude.next((e) => !!e.url && !!e.prompt);
      expect(new URL(screen.url!).protocol).toBe("https:");
      expect((await send("PUT", claude.path, { step: 1, answer: "stale" })).status).toBe(409);
      await send("PUT", claude.path, { step: screen.prompt!.step, answer: "test-code" });
      expect((await claude.next((e) => !!e.done)).error).toBeUndefined();
      await claude.stream.cancel();
      const connected = await state();
      expect(connected.providers.find((p) => p.id === "anthropic")).toMatchObject({ signedIn: true, configured: true });
      expect(connected.models.some((m) => m.provider === "anthropic")).toBe(true);
      expect(JSON.stringify(connected)).not.toContain(access);
      expect(JSON.stringify(connected)).not.toContain(refresh);
      expect((await Models.create(join(dir, "agent"))).runtime.isUsingOAuth("anthropic")).toBe(true);
      expect((await send("DELETE", "auth/anthropic")).status).toBe(200);
      expect((await state()).providers.find((p) => p.id === "anthropic")?.signedIn).toBe(false);
      const codex = await start("openai-codex");
      await codex.choose(/device code/i);
      expect((await codex.next((e) => !!e.code)).code).toBe("TEST-CODE");
      await send("DELETE", codex.path);
      expect((await codex.next((e) => !!e.done)).error).toContain("cancelled");
      await codex.stream.cancel();
    } finally {
      network.mockRestore();
    }
  });

  test("sends nothing until a model is chosen", async () => {
    const id = await create("unchosen");
    await send("PUT", "settings", { provider: null, model: null });
    const refused = await send("POST", `projects/${id}/message`, { text: "hello", uploads: [] });
    await send("PUT", "settings", { provider: "fake", model: "fake" });
    expect(refused.status).toBe(400);
    expect((await get(id)).transcript).toEqual([]);
  });

  test("refuses other origins", async () => {
    const status = async (headers: Record<string, string>) => (await call("projects", { headers })).status;
    expect((await call("projects", { method: "POST", body: "{}", headers: {} })).status).toBe(403);
    expect(await status({ origin: "http://evil.example" })).toBe(403);
    expect(await status({ origin: "null" })).toBe(403);
    expect(await status({ host: "paint.example", origin: "https://paint.example" })).toBe(200);
    expect(await status({ origin: `http://127.0.0.1:${server.port}` })).toBe(200);
  });

  test("a chat that builds a version, and its download", async () => {
    const id = await create("first");
    const events: ProjectEvent[] = [];
    const stream = (await call(`projects/${id}/events`)).body!.getReader();
    const reading = (async () => {
      let text = "";
      for (;;) {
        const { value, done } = await stream.read();
        if (done) return;
        text += new TextDecoder().decode(value);
        const lines = text.split("\n\n");
        text = lines.pop()!;
        for (const line of lines) if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
      }
    })();

    expect((await call(`projects/${id}/uploads?name=art.png`, { method: "POST", body: png })).status).toBe(200);
    await message(id, "build", ["art.png"]);
    await until(() => events.some((e) => e.type === "status" && !e.running && e.usage.output > 0));
    await stream.cancel();
    await reading;

    const project = await get(id);
    expect(project.versions.map((v) => v.n)).toEqual([1]);
    expect(project.transcript[0]).toMatchObject({ role: "user", text: "build", images: ["uploads/art.png"] });
    const build = project.transcript.find((e) => e.tool?.name === "build_paint")!;
    expect(build.tool).toMatchObject({ done: true, error: false });
    expect(build.images[0]).toBe("versions/1/previews/sheet.png");
    expect(project.usage.input).toBeGreaterThan(0);
    expect(project.usage.cost).toBeGreaterThan(0);
    expect(events.some((e) => e.type === "version" && e.version.n === 1)).toBe(true);
    const shown = events.flatMap((e) => (e.type === "entry" ? [e.entry] : []));
    expect([...new Set(shown.map((e) => e.id))]).toEqual(project.transcript.map((e) => e.id));
    const system = JSON.stringify(requests.at(-1)!.messages[0]);
    expect(system).toContain("iracing-livery-design");
    expect(system).toContain("A skill the user added.");
    // The render reached the model as an image.
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("data:image/png;base64,");

    expect((await call(`projects/${id}/file?path=${build.images[0]}`)).headers.get("content-type")).toBe("image/png");
    expect((await call(`projects/${id}/pixels?version=1&kind=spec`)).headers.get("x-width")).toBe("1024");

    writeFileSync(join(dir, "projects", id, "notes.json"), JSON.stringify({ colour: `red, key ${KEY}` }));
    // A link is not the user's upload, and may lead anywhere.
    symlinkSync(join(dir, "agent", "auth.json"), join(dir, "projects", id, "uploads", "link.png"));
    await send("PUT", "settings", { customerId: "123456" });
    const zip = unzipSync(await (await call(`projects/${id}/versions/1/download`)).bytes());
    const files = [
      "README.txt",
      "brief.md",
      "car_123456.tga",
      "car_spec_123456.mip",
      "car_spec_123456.tga",
      "design.ts",
      "notes.json",
      "previews/sheet.png",
      "uploads/art.png",
    ];
    expect(Object.keys(zip).sort()).toEqual(files);
    expect(new TextDecoder().decode(zip["brief.md"])).toBe("build\n");
    expect(new TextDecoder().decode(zip["notes.json"])).not.toContain(KEY);
    const debug = unzipSync(await (await call(`projects/${id}/versions/1/download?log`)).bytes());
    expect(Object.keys(debug).sort()).toEqual([...files, "conversation.jsonl.gz"].sort());
    const log = new TextDecoder().decode(Bun.gunzipSync(debug["conversation.jsonl.gz"] as Uint8Array<ArrayBuffer>));
    const entries = log
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(entries.flatMap((e) => e.message?.content ?? []).some((c) => c.name === "build_paint")).toBe(true);
    await send("PUT", "settings", { customerId: "" });

    const design = join(dir, "projects", id, "design.ts");
    writeFileSync(design, "changed");
    expect((await send("POST", `projects/${id}/versions/1/restore`)).status).toBe(204);
    expect(readFileSync(design, "utf8")).toBe("// design\n");
  }, 20_000);

  test("a printed key is redacted from the chat and the session", async () => {
    const id = await create("secret");
    await message(id, `tool read ${JSON.stringify({ path: join(dir, "agent", "auth.json") })}`);
    const project = await idle(id);
    expect(project.transcript.find((e) => e.tool)!.text).toContain("[redacted]");
    expect(JSON.stringify(project)).not.toContain(KEY);
    const sessions = join(dir, "projects", id, "session");
    for (const name of readdirSync(sessions)) expect(readFileSync(join(sessions, name), "utf8")).not.toContain(KEY);
  }, 20_000);

  test("steers, stops with its child processes, and runs two projects at once", async () => {
    const [a, b] = [await create("a"), await create("b")];
    const { started, stopped } = slow;
    await message(a, "slow 30000");
    await until(() => slow.started > started);
    await message(b, "hello from b");
    expect(last(await idle(b)).text).toBe("heard: hello from b");
    expect((await get(a)).running).toBe(true);
    expect((await send("POST", `projects/${a}/stop`)).status).toBe(204);
    expect((await get(a)).running).toBe(false);
    expect(slow.stopped).toBe(stopped + 1);

    await message(a, "slow 1000");
    await until(async () => (await get(a)).transcript.some((e: ChatEntry) => e.tool?.summary === "1000"));
    await message(a, "make it blue");
    const steered = await idle(a);
    expect(last(steered).text).toEndWith("slow 1000 | make it blue");
  }, 20_000);

  test("resumes after a restart that cut off a tool call", async () => {
    const id = await create("resume");
    const { started } = slow;
    await message(id, "slow 30000");
    await until(() => slow.started > started);
    // What a killed server leaves: the call in the session file, and no result.
    const sessions = join(dir, "projects", id, "session");
    const saved = readdirSync(sessions).map((n) => [n, readFileSync(join(sessions, n))] as const);
    await ai.close();
    for (const [name, bytes] of saved) writeFileSync(join(sessions, name), bytes);
    ai = await createAi(options);

    const cut = await get(id);
    expect(cut.running).toBe(false);
    expect(last(cut).tool).toMatchObject({ done: true, error: true });
    await message(id, "carry on");
    const resumed = await idle(id);
    expect(last(resumed).text).toEndWith("slow 30000 | carry on");
  }, 20_000);

  test("uploads must be images of bounded size under plain names", async () => {
    const id = await create("uploads");
    const upload = async (name: string, body: Uint8Array<ArrayBuffer>) =>
      (await call(`projects/${id}/uploads?name=${encodeURIComponent(name)}`, { method: "POST", body })).status;
    expect(await upload("../x.png", png)).toBe(400);
    expect(await upload("x.txt", png)).toBe(415);
    expect(await upload("x.png", new TextEncoder().encode("not an image"))).toBe(422);
    expect(await upload("x.png", png.subarray(0, 20))).toBe(422);
    expect(await upload("x.png", new Uint8Array(21 * 1024 * 1024))).toBe(413);
    expect((await get(id)).uploads).toEqual([]);
  });

  test("codemode scripts call the project's tools, without showing stored keys", async () => {
    const id = await create("scripted");
    const code = `const info = await tools.project_info({}); const key = await tools.read({ path: "${join(dir, "agent", "auth.json")}" });
      return [info.name, info.car, key];`;
    await send("PUT", "auth/openai", { apiKey: KEY });
    await message(id, `tool codemode ${JSON.stringify({ code })}`);
    const tools = (await idle(id)).transcript.filter((e) => e.role === "tool");
    expect(tools.map((e) => e.tool!.name)).toEqual(["codemode"]);
    expect(tools[0].tool!.error).toBe(false);
    expect(tools[0].text).toContain("scripted");
    expect(tools[0].text).toContain("testcar");
    expect(tools[0].text).toContain("[redacted]");
    expect(tools[0].text).not.toContain(KEY);
  });

  test("the prompt names exactly the tools the model is given, and no shell", async () => {
    const id = await create("prompted");
    await message(id, "hello");
    await idle(id);
    const { tools, messages } = requests.at(-1)!;
    const declared = tools.map((t) => t.function.name).sort();
    const prompt = String(typeof messages[0].content === "string" ? messages[0].content : messages[0].content![0].text);
    const listed = prompt.slice(prompt.indexOf("# Tools"), prompt.indexOf("Call only these")).match(/^- (\w+):/gm)!;
    expect(listed.map((line) => line.slice(2, -1)).sort()).toEqual(declared);
    expect(declared).not.toContain("bash");
  });

  test("layer tools protect, preview and restore editable sources", async () => {
    const id = await create("layers");
    const run = async (name: string, args: object, error = false) => {
      await message(id, `tool ${name} ${JSON.stringify(args)}`);
      const entry = (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!;
      expect(entry.tool!.error, entry.text).toBe(error);
      return entry;
    };
    const name = "logo";
    const source = "return {colour:[10,20,30]};";
    await run("add_layer", { name, source, locked: true, visible: false });
    await run("edit_layer", { name, source: "return {rough:80};" }, true);
    await run("remove_layer", { name }, true);
    await run("write", { path: "design.ts", content: "lost" }, true);
    await run("delete_file", { path: "./design.ts" }, true);
    expect((await run("preview_layer", { name })).images[0]).toStartWith("renders/");
    expect((await get(id)).versions).toEqual([]);
    await run("build_paint", {});
    await run("set_layer_properties", { name, locked: false });
    await run("edit_layer", { name, source: "return {rough:80};" });
    expect((await run("list_layers", { name })).text).toContain("rough:80");
    await run("remove_layer", { name });
    expect((await run("list_layers", {})).text).not.toContain(name);
    expect((await send("POST", `projects/${id}/versions/1/restore`)).status).toBe(204);
    const restored = await run("list_layers", { name });
    expect(JSON.parse(restored.text)).toMatchObject({ name, source, locked: true, visible: false });
  }, 20000);

  test("layer tools never replace an existing plain design", async () => {
    const id = await create("legacy");
    const path = join(dir, "projects", id, "design.ts");
    writeFileSync(path, "// legacy");
    await message(id, `tool add_layer ${JSON.stringify({ name: "base", source: "return {rough:10};" })}`);
    expect((await idle(id)).transcript.find((e) => e.tool)!.tool!.error).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("// legacy");
  });
  test("files are copied and moved within the project, keeping versions and chat", async () => {
    const id = await create("files");
    const project = join(dir, "projects", id);
    writeFileSync(join(project, "a.txt"), "one");
    writeFileSync(join(project, "b.txt"), "two");
    const run = async (name: string, args: object) => {
      await message(id, `tool ${name} ${JSON.stringify(args)}`);
      return (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!.tool!.error;
    };
    expect(await run("copy_file", { from: "a.txt", to: "b.txt" })).toBe(true);
    expect(await run("move_file", { from: "a.txt", to: "../escaped.txt" })).toBe(true);
    expect(await run("move_file", { from: "project.json", to: "gone.json" })).toBe(true);
    expect(await run("copy_file", { from: "a.txt", to: "versions/9/design.ts" })).toBe(true);
    expect(readFileSync(join(project, "b.txt"), "utf8")).toBe("two");
    expect(await run("copy_file", { from: "a.txt", to: "b.txt", overwrite: true })).toBe(false);
    expect(await run("move_file", { from: "a.txt", to: "sub/c.txt" })).toBe(false);
    expect(readFileSync(join(project, "b.txt"), "utf8")).toBe("one");
    expect(readFileSync(join(project, "sub", "c.txt"), "utf8")).toBe("one");
    expect(existsSync(join(project, "a.txt"))).toBe(false);
  });

  test("web_search is keyless until a key is saved, and never shows the key", async () => {
    const id = await create("searching");
    const fromEnvironment = process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_API_KEY;
    const real = globalThis.fetch;
    const sent: Headers[] = [];
    let limited = false;
    const tavily = spyOn(globalThis, "fetch").mockImplementation((async (input: string, init?: RequestInit) => {
      if (input !== "https://api.tavily.com/search") return real(input, init);
      sent.push(new Headers(init!.headers));
      if (limited) return new Response("limit reached: get a key", { status: 429 });
      // A reply that repeats the key must not carry it into the chat.
      const content = sent.at(-1)!.get("authorization") ?? "none";
      return Response.json({ results: [{ title: "Gulf", url: "https://a.test", content }], images: ["b.png"] });
    }) as typeof fetch);
    const run = async () => {
      await message(id, `tool web_search ${JSON.stringify({ query: "gulf livery" })}`);
      return (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!.tool!.error;
    };
    const output = () =>
      JSON.stringify(
        requests
          .at(-1)!
          .messages.filter((m) => m.role === "tool")
          .at(-1),
      );
    const save = async (apiKey: string) => (await (await send("PUT", "search", { apiKey })).json()) as AiState;
    try {
      expect(await run()).toBe(false);
      expect(sent.at(-1)!.get("x-tavily-access-mode")).toBe("keyless");
      expect(output()).toContain("b.png");

      expect((await save("tvly-SECRET-0123456789")).searchKey).toBe(true);
      expect(await run()).toBe(false);
      expect(sent.at(-1)!.get("authorization")).toBe("Bearer tvly-SECRET-0123456789");
      expect(output()).toContain("Bearer [redacted]");
      expect(output()).not.toContain("tvly-SECRET");

      limited = true;
      expect(await run()).toBe(true);
      expect(output()).toContain("limit reached: get a key");

      limited = false;
      expect((await save("")).searchKey).toBe(false);
    } finally {
      tavily.mockRestore();
      if (fromEnvironment !== undefined) process.env.TAVILY_API_KEY = fromEnvironment;
    }
  });

  test("fetch_url saves pictures, reads pages as Markdown and refuses other schemes", async () => {
    const id = await create("fetching");
    const project = join(dir, "projects", id);
    const png = await encodeImage({ width: 4, height: 2, data: new Uint8Array(24) }, ".png");
    const site = Bun.serve({
      port: 0,
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/art/red%20car.png") return new Response(new Blob([png as Uint8Array<ArrayBuffer>]));
        if (pathname === "/zip") return new Response("PK", { headers: { "content-type": "application/zip" } });
        const long = pathname === "/long" ? `<p>${"x".repeat(30_000)}END</p>` : "";
        const html = `<meta property="og:image" content="/og.png"><h1>Liveries</h1><img src="art/a.png" alt="A">`;
        return new Response(html + long, { headers: { "content-type": "text/html" } });
      },
    });
    const run = async (args: object) => {
      await message(id, `tool fetch_url ${JSON.stringify(args)}`);
      return (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!;
    };
    const url = (path: string) => new URL(path, site.url).href;
    const output = () =>
      JSON.stringify(
        requests
          .at(-1)!
          .messages.filter((m) => m.role === "tool")
          .at(-1),
      );
    try {
      const picture = await run({ url: url("/art/red%20car.png") });
      expect(picture.tool!.error).toBe(false);
      expect(picture.images).toHaveLength(1);
      expect(output()).toContain("downloads/red-20car.png: 4x2");
      expect(readFileSync(join(project, "downloads", "red-20car.png"))).toEqual(Buffer.from(png));

      expect((await run({ url: url("/page") })).tool!.error).toBe(false);
      expect(output()).toContain("# Liveries");
      expect(output()).toContain(`![A](${url("/art/a.png")})`);
      expect(output()).toContain(`Preview image: ${url("/og.png")}`);

      await run({ url: url("/long") });
      expect(output()).toContain("offset 20000");
      expect(output()).not.toContain("xEND");
      await run({ url: url("/long"), offset: 20000 });
      expect(output()).toContain("xEND");

      expect((await run({ url: url("/zip") })).tool!.error).toBe(true);
      expect((await run({ url: "file:///etc/hostname" })).tool!.error).toBe(true);
    } finally {
      site.stop(true);
    }
  });

  test("tracing, comparing and collages give pictures and files to save", async () => {
    const id = await create("artwork");
    const project = join(dir, "projects", id);
    // A black square with a white hole, and the same without the hole.
    const square = async (name: string, hole: boolean) => {
      const data = new Uint8Array(64 * 64 * 3).fill(255);
      for (let y = 8; y < 56; y++)
        for (let x = 8; x < 56; x++)
          if (!hole || x < 24 || x >= 40 || y < 24 || y >= 40) data.fill(0, (y * 64 + x) * 3, (y * 64 + x) * 3 + 3);
      writeFileSync(join(project, "uploads", name), await encodeImage({ width: 64, height: 64, data }, ".png"));
      return `uploads/${name}`;
    };
    const [holed, solid] = [await square("holed.png", true), await square("solid.png", false)];
    const run = async (name: string, args: object) => {
      await message(id, `tool ${name} ${JSON.stringify(args)}`);
      const entry = (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!;
      expect(entry.tool!.error).toBe(false);
      return entry;
    };

    const traced = await run("trace_image", { path: holed, name: "mark", colors: 2 });
    expect(traced.save).toEqual(["exports/mark.svg"]);
    const { shapes } = await Bun.file(join(project, "exports", "mark.json")).json();
    const black = shapes.find((s: Outline) => s.color === "#000000");
    expect(black.holes).toHaveLength(1);
    expect(Math.min(...black.points.map((p: number[]) => p[0]))).toBeCloseTo(8 / 64, 1);
    expect((await call(`projects/${id}/file?path=exports/mark.svg`)).status).toBe(200);

    // The hole is 16x16 of 64x64.
    expect((await run("diff_images", { first: holed, second: solid })).text).toBe("6.3% of pixels differ");

    const first = await run("export_collage", { paths: [holed, solid], name: "sheet" });
    const again = await run("export_collage", { paths: [holed], name: "sheet" });
    expect([first.save, again.save]).toEqual([["exports/sheet.png"], ["exports/sheet-2.png"]]);
    const made = await decodeImage(await Bun.file(join(project, "exports", "sheet.png")).bytes());
    expect([made.width, made.height]).toEqual([2 * 816 + 16, 832]);
  }, 20_000);

  test("edit_image applies its operations in order, and delete_file stays within the project", async () => {
    const id = await create("editing");
    const project = join(dir, "projects", id);
    // A red square on white.
    const data = new Uint8Array(64 * 64 * 3).fill(255);
    for (let y = 16; y < 48; y++) for (let x = 16; x < 48; x++) data.set([255, 0, 0], (y * 64 + x) * 3);
    writeFileSync(join(project, "uploads", "logo.png"), await encodeImage({ width: 64, height: 64, data }, ".png"));
    const run = async (name: string, args: object) => {
      await message(id, `tool ${name} ${JSON.stringify(args)}`);
      return (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!;
    };

    const made = await run("edit_image", {
      path: "uploads/logo.png",
      name: "cut",
      operations: [
        { op: "remove_background" },
        { op: "trim" },
        { op: "resize", width: 16 },
        { op: "replace_color", color: "#ff0000", to: "#0000ff" },
      ],
    });
    expect(made.save).toEqual(["exports/cut.png"]);
    const cut = await decodePicture(await Bun.file(join(project, "exports", "cut.png")).bytes());
    expect([cut.width, cut.height]).toEqual([16, 16]);
    expect([...cut.data.subarray(0, 4)]).toEqual([0, 0, 255, 255]);

    const laid = await run("edit_image", {
      path: "uploads/logo.png",
      name: "laid",
      operations: [{ op: "composite", path: "exports/cut.png", left: 0, top: 0, width: 0.25 }],
    });
    expect(laid.tool!.error).toBe(false);
    const top = await decodePicture(await Bun.file(join(project, "exports", "laid.png")).bytes());
    expect([...top.data.subarray(0, 3)]).toEqual([0, 0, 255]);
    expect([...top.data.subarray(20 * 4, 20 * 4 + 3)]).toEqual([255, 255, 255]);

    expect((await run("delete_file", { path: "versions" })).tool!.error).toBe(true);
    expect((await run("delete_file", { path: "." })).tool!.error).toBe(true);
    expect((await run("delete_file", { path: "exports/cut.png" })).tool!.error).toBe(false);
    expect(existsSync(join(project, "exports", "cut.png"))).toBe(false);
  }, 20_000);

  test("each tool takes an intent, which the chat shows with how long the call ran", async () => {
    const id = await create("intents");
    await message(id, `tool describe_car ${JSON.stringify({ i: "Checking the layers.", layer: "x" })}`);
    await idle(id);

    const { parameters } = requests.at(-1)!.tools.find((t) => t.function.name === "describe_car")!.function;
    expect([Object.keys(parameters.properties)[0], parameters.required]).toEqual(["i", ["i"]]);
    // As a reload reads it, from the session file.
    const { transcript } = (await (await call(`projects/${id}`)).json()) as Project;
    const row = transcript.find((e) => e.role === "tool")!;
    expect(row.tool).toMatchObject({ intent: "Checking the layers", done: true, error: false });
    expect(row.tool!.ms).toBeGreaterThanOrEqual(0);
  });

  test("text_to_shapes merges a glyph's overlapping strokes and keeps its holes", async () => {
    // A downloaded font is kept in the cache, so one made here stands in for Google's. Its A is a square frame and
    // a bar that overlaps the frame's right side.
    const path = new opentype.Path();
    const box = (left: number, bottom: number, right: number, top: number, hole = false) => {
      const corners = [
        [left, bottom],
        [left, top],
        [right, top],
        [right, bottom],
      ];
      if (hole) corners.reverse();
      corners.forEach(([x, y], i) => (i ? path.lineTo(x, y) : path.moveTo(x, y)));
      path.close();
    };
    box(0, 0, 600, 600);
    box(200, 200, 400, 400, true);
    box(500, 250, 900, 350);
    const glyph = (name: string, unicode: number, outline: InstanceType<typeof opentype.Path>) =>
      new opentype.Glyph({ name, unicode, advanceWidth: 1000, path: outline });
    const font = new opentype.Font({
      familyName: "Fixture",
      styleName: "Regular",
      unitsPerEm: 1000,
      ascender: 800,
      descender: -200,
      glyphs: [glyph(".notdef", 0, new opentype.Path()), glyph("A", 65, path)],
    });
    mkdirSync(join(dir, "cache", "fonts"), { recursive: true });
    writeFileSync(join(dir, "cache", "fonts", "Fixture-400.ttf"), new Uint8Array(font.toArrayBuffer()));

    const id = await create("lettered");
    await message(
      id,
      `tool text_to_shapes ${JSON.stringify({ text: "A", font: "Fixture", name: "word", color: "#ff0000" })}`,
    );
    const made = (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!;
    expect(made.tool!.error).toBe(false);
    expect(made.save).toEqual(["exports/word.svg"]);
    const { shapes } = await Bun.file(join(dir, "projects", id, "exports", "word.json")).json();
    expect(shapes.map((s: Outline) => [s.color, s.holes.length])).toEqual([["#ff0000", 1]]);
  });

  test("search_fonts filters the families and lists the most used first", async () => {
    // The list is kept in the cache, so one written here stands in for Google's.
    const family = (name: string, category: string, popularity: number, styles: string[]) => ({
      family: name,
      category,
      popularity,
      fonts: Object.fromEntries(styles.map((s) => [s, {}])),
    });
    mkdirSync(join(dir, "cache", "fonts"), { recursive: true });
    writeFileSync(
      join(dir, "cache", "fonts", "families.json"),
      JSON.stringify([
        family("Racing Two", "Display", 9, ["400", "700i"]),
        family("Racing One", "Display", 2, ["400"]),
        family("Racing Sans", "Sans Serif", 1, ["700i"]),
        family("Other", "Display", 3, ["700i"]),
      ]),
    );
    const id = await create("fonts");
    const search = async (args: object) => {
      await message(id, `tool search_fonts ${JSON.stringify(args)}`);
      return JSON.parse((await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!.text);
    };
    const named = await search({ query: "racing", category: "Display" });
    expect(named.fonts.map((f: { family: string }) => f.family)).toEqual(["Racing One", "Racing Two"]);
    const bold = await search({ weight: 700, italic: true, limit: 2 });
    expect([bold.matches, bold.fonts.map((f: { family: string }) => f.family)]).toEqual([3, ["Racing Sans", "Other"]]);
  });

  test("notes are saved by name, deleted, and come back with project_info", async () => {
    const id = await create("noted");
    const run = async (name: string, args: object) => {
      await message(id, `tool ${name} ${JSON.stringify(args)}`);
      return (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!;
    };
    const notes = async () => JSON.parse((await run("project_info", {})).text).notes;
    expect(await notes()).toEqual({});
    // Saved at once by one script, none is lost.
    const code = `await Promise.all([["font", "Arial"], ["accent", "#ff6600"], ["number", "7"]].map(([name, note]) => tools.save_note({ name, note })));`;
    await run("codemode", { code });
    await run("save_note", { name: "font", note: "Racing Sans One" });
    await run("delete_note", { name: "number" });
    expect((await run("delete_note", { name: "number" })).tool!.error).toBe(true);
    expect(await notes()).toEqual({ font: "Racing Sans One", accent: "#ff6600" });
    expect(JSON.parse((await run("read_all_notes", {})).text)).toEqual(await notes());
  });

  test("the event stream says what a run is doing, also to a page that joins late", async () => {
    const id = await create("watched");
    const watch = async (until: (event: ProjectEvent, i: number, all: ProjectEvent[]) => boolean) => {
      const reader = (await call(`projects/${id}/events`)).body!.pipeThrough(new TextDecoderStream()).getReader();
      const seen: ProjectEvent[] = [];
      let text = "";
      while (!seen.some(until)) {
        text += (await reader.read()).value;
        const parts = text.split("\n\n");
        text = parts.pop()!;
        seen.push(...parts.filter((p) => p.startsWith("data: ")).map((p) => JSON.parse(p.slice(6))));
      }
      await reader.cancel();
      return seen;
    };
    // The stream opens with an idle status; the run's end is the idle one after some activity.
    const whole = watch(
      (e, i, all) => e.type === "status" && !e.running && all.slice(0, i).some((a) => a.type === "activity"),
    );
    await Bun.sleep(50);
    await message(id, "slow 600");
    await Bun.sleep(300);
    const late = await watch((e) => e.type === "activity");
    const joined = late.find((e) => e.type === "activity")!.activity;
    expect([joined.phase, joined.tool]).toEqual(["executing", "describe_car"]);
    expect(joined.elapsed).toBeGreaterThan(0);

    const reported = (await whole).filter((e) => e.type === "activity").map((e) => e.activity);
    // Each phase's clock starts with the phase.
    expect(Math.max(...reported.map((a) => a.elapsed))).toBeLessThan(10_000);
    const phases = reported.map((a) => a.phase).filter((p, i, all) => p !== all[i - 1]);
    expect(phases).toEqual(["waiting", "preparing", "executing", "waiting", "receiving"]);

    const reasoned = watch(
      (e, i, all) => e.type === "status" && !e.running && all.slice(0, i).some((a) => a.type === "activity"),
    );
    await Bun.sleep(50);
    await message(id, "ponder");
    expect(
      (await reasoned)
        .filter((e) => e.type === "activity")
        .map((e) => e.activity.phase)
        .filter((p, i, all) => p !== all[i - 1]),
    ).toEqual(["waiting", "thinking", "receiving"]);
  });

  test("view_image stacks images into the chat, and image_colors names their colours", async () => {
    const id = await create("viewing");
    await call(`projects/${id}/uploads?name=art.png`, { method: "POST", body: png });
    await message(id, `tool view_image ${JSON.stringify({ paths: ["uploads/art.png", "uploads/art.png"] })}`);
    const shown = (await idle(id)).transcript.find((e) => e.role === "tool")!;
    expect(shown.text).toContain("uploads/art.png: 8x8");
    const stacked = await decodeImage(await (await call(`projects/${id}/file?path=${shown.images[0]}`)).bytes());
    expect([stacked.width, stacked.height]).toEqual([8, 24]);
    await message(id, `tool image_colors ${JSON.stringify({ path: "uploads/art.png" })}`);
    const colours = (await idle(id)).transcript.filter((e) => e.role === "tool").at(-1)!;
    expect(JSON.parse(colours.text).colours).toEqual([{ hex: "#787878", share: 1 }]);
  });

  test("old pictures are no longer sent once there are too many", () => {
    const shot = (name: string) => ({
      role: "toolResult",
      content: [
        { type: "text", text: name },
        { type: "image", data: "x".repeat(1024 * 1024) },
      ],
    });
    const sent = (count: number) =>
      prunedImages(Array.from({ length: count }, (_, i) => shot(`${i}`))).map((m) => m.content[1].type === "image");
    expect(sent(12).every(Boolean)).toBe(true);
    // One over the limit drops a whole step of the oldest, and the next few change nothing more.
    expect(sent(13).indexOf(true)).toBe(6);
    expect(sent(18).indexOf(true)).toBe(6);
    expect(sent(19).indexOf(true)).toBe(12);
  });

  test("a long session is compacted well before a large model's window is full", async () => {
    await send("PUT", "settings", { provider: "fake", model: "wide" });
    const id = await create("long");
    const entries = () =>
      readdirSync(join(dir, "projects", id, "session"))
        .flatMap((f) =>
          readFileSync(join(dir, "projects", id, "session", f), "utf8")
            .trim()
            .split("\n"),
        )
        .map((line) => JSON.parse(line).type);
    for (let i = 0; i < 2; i++) {
      await message(id, `long ${"stripe ".repeat(15_000)}`);
      await idle(id);
    }
    await send("PUT", "settings", { provider: "fake", model: "fake" });
    expect(entries()).toContain("compaction");
  });

  test("large pictures are scaled down and resampled for the model", async () => {
    const side = 2400;
    const noise = new Uint8Array(side * side * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
    const large = await encodeImage({ width: side, height: side, data: noise }, ".png");
    const sent = await forModel(large);
    expect(sent.mimeType).toBe("image/jpeg");
    expect((await decodeImage(sent.bytes)).width).toBe(1024);
    expect((await forModel(png)).bytes).toBe(png);
  });

  test("an endpoint override moves a session's requests, keeping the provider's path", async () => {
    const hits: string[] = [];
    const proxy = Bun.serve({
      port: 0,
      fetch: (request) => (hits.push(new URL(request.url).pathname), new Response("no", { status: 400 })),
    });
    const id = await create("endpoint");
    const say = async () => {
      await send("POST", `projects/${id}/message`, { text: "hello", uploads: [] });
      while ((await get(id)).running) await Bun.sleep(20);
    };
    await say();
    for (const endpoint of [`http://127.0.0.1:${proxy.port}`, `http://127.0.0.1:${proxy.port}/gateway/`]) {
      expect((await send("PUT", "settings", { endpoints: { fake: { url: endpoint, on: true } } })).status).toBe(200);
      await say();
    }
    await send("PUT", "settings", { endpoints: { fake: { url: `http://127.0.0.1:${proxy.port}`, on: false } } });
    await say();
    proxy.stop(true);
    expect(hits).toEqual(["/v1/chat/completions", "/gateway/chat/completions"]);
    expect((await get(id)).transcript.at(-1)!.text).toContain("hello | hello | hello | hello");
  });

  test("an image model adds generate_image, sent to the provider's overridden endpoint", async () => {
    const png = await new Bun.Image(await encodeImage({ width: 8, height: 4, data: new Uint8Array(96) })).png().bytes();
    const asked: { path: string; body: Record<string, unknown> }[] = [];
    let reply: "image" | "error" | "text" | "nothing" = "image";
    const images = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Record<string, unknown>;
        asked.push({ path: new URL(request.url).pathname, body });
        if (reply === "nothing") return new Promise<Response>(() => {});
        if (reply === "text") return Response.json({ data: [] });
        if (reply === "error") return Response.json({ error: { message: "no credit left" } }, { status: 402 });
        const data = [{ b64_json: Buffer.from(png).toString("base64"), media_type: "image/png" }];
        return Response.json({ data, usage: { prompt_tokens: 5, completion_tokens: 7, cost: 0.25 } });
      },
    });
    await send("PUT", "auth/openrouter", { apiKey: KEY });
    const endpoints = { openrouter: { url: `http://127.0.0.1:${images.port}/gateway`, on: true } };
    await send("PUT", "settings", { endpoints });
    const { imageModels } = (await (await call("state")).json()) as AiState;
    const imageModel = "black-forest-labs/flux.2-flex";
    expect(imageModels.some((m) => m.provider === "openrouter" && m.id === imageModel)).toBe(true);

    const id = await create("artwork");
    const say = async (text: string) => {
      await message(id, text);
      await until(async () => !(await get(id)).running);
      return requests.at(-1)!.tools.map((t) => t.function.name);
    };
    expect(await say("hello")).not.toContain("generate_image");

    // A saved model that is gone leaves the chat working, without the tool.
    await send("PUT", "settings", { imageProvider: "openrouter", imageModel: "no/such-model" });
    expect(await say("still there")).not.toContain("generate_image");
    expect((await get(id)).transcript.at(-1)!.text).toContain("still there");

    await send("PUT", "settings", { imageProvider: "openrouter", imageModel });
    const args = { name: "mascot", prompt: "a fox", aspect_ratio: "16:9", size: "2K" };
    expect(await say(`tool generate_image ${JSON.stringify(args)}`)).toContain("generate_image");
    expect(asked[0].path).toBe("/gateway/images");
    expect(asked[0].body).toMatchObject({ model: imageModel, prompt: "a fox", aspect_ratio: "16:9", resolution: "2K" });
    // The session was reopened to add the tool, with its history.
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("still there");
    const project = join(dir, "projects", id);
    expect((await decodeImage(await Bun.file(join(project, "exports/mascot.png")).bytes())).width).toBe(8);
    expect((await get(id)).usage.cost).toBeGreaterThan(0.25);

    await say(`tool generate_image ${JSON.stringify({ ...args, references: ["exports/mascot.png"] })}`);
    expect(asked[1].body.input_references).toHaveLength(1);
    expect(existsSync(join(project, "exports/mascot-2.png"))).toBe(true);

    await say(`tool generate_image ${JSON.stringify({ ...args, references: ["../../agent/auth.json"] })}`);
    expect(asked).toHaveLength(2);
    expect((await get(id)).transcript.map((e) => JSON.stringify(e)).join()).toContain("not inside the project");

    writeFileSync(
      join(project, "uploads/flag.tga"),
      // Uncompressed true colour, 4x2, 24 bits.
      Uint8Array.from([0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 2, 0, 24, 0, ...new Uint8Array(24)]),
    );
    await say(`tool generate_image ${JSON.stringify({ ...args, references: ["uploads/flag.tga"] })}`);
    const [sent] = asked[2].body.input_references as { image_url: { url: string } }[];
    expect(sent.image_url.url).toStartWith("data:image/png;base64,");

    await say(`tool generate_image ${JSON.stringify({ ...args, name: "../bad" })}`);
    expect(asked).toHaveLength(3);

    const failure = async (how: typeof reply, sending: object = args) => {
      reply = how;
      await say(`tool generate_image ${JSON.stringify(sending)}`);
      return JSON.stringify((await get(id)).transcript.findLast((e) => e.role === "tool"));
    };
    expect(await failure("text")).toContain("no images");
    expect(await failure("nothing")).toContain("timed out after 1000ms");
    expect(await failure("error")).toContain("no credit left");

    reply = "image";
    const before = asked.length;
    await send("PUT", "settings", { imageModel: "recraft/recraft-v2" });
    expect(await failure("image", { ...args, references: ["exports/mascot.png"] })).toContain(
      "takes no reference images",
    );
    expect(asked).toHaveLength(before);

    await send("PUT", "settings", { imageProvider: null, imageModel: null });
    expect(await say("bye")).not.toContain("generate_image");
    await send("PUT", "settings", { endpoints: { openrouter: { url: "", on: false } } });
    images.stop(true);
  });

  test("a reply that stops partway is aborted and reported", async () => {
    const id = await create("stalled");
    const stream = (await call(`projects/${id}/events`)).body!.getReader();
    await message(id, "stall");
    expect((await send("POST", `projects/${id}/versions/1/restore`)).status).not.toBe(204);
    let events = "";
    while (!events.includes("the model stopped responding")) {
      const { value, done } = await stream.read();
      if (done) break;
      events += new TextDecoder().decode(value);
    }
    await stream.cancel();
    expect(events).toContain("the model stopped responding");
    const project = await idle(id);
    expect(last(project).text).toContain("Stopped.");
  });

  test("a version keeps the design that was built, not one edited during the build", async () => {
    const id = await create("edited");
    const design = join(dir, "projects", id, "design.ts");
    writeFileSync(design, "built");
    await new Projects(join(dir, "projects")).addVersion(id, async (path, out) => {
      expect(readFileSync(path, "utf8")).toBe("built");
      writeFileSync(design, "edited since");
      return engine.buildPaint({ carId: "testcar", design: path, out, env: { pack: "", cache: "" } });
    });
    expect(readFileSync(join(dir, "projects", id, "versions", "1", "design.ts"), "utf8")).toBe("built");
  });

  test("keys from the environment and models.json are redacted too", async () => {
    const home = join(scratch, "redact");
    mkdirSync(home, { recursive: true });
    await Bun.write(join(home, "models.json"), JSON.stringify({ providers: { x: { apiKey: "from-models-file" } } }));
    process.env.IRPAINT_TEST_API_KEY = "from-the-environment";
    try {
      const models = await Models.create(home);
      expect(models.redact("from-models-file from-the-environment")).toBe("[redacted] [redacted]");
    } finally {
      delete process.env.IRPAINT_TEST_API_KEY;
    }
  });

  test("serves nothing outside a project's own folders", async () => {
    const id = await create("paths");
    symlinkSync(join(dir, "agent", "auth.json"), join(dir, "projects", id, "uploads", "link.png"));
    for (const path of [
      "../../agent/auth.json",
      "uploads/../../../agent/auth.json",
      "project.json",
      "uploads/link.png",
      join(dir, "agent", "auth.json"),
    ])
      expect((await call(`projects/${id}/file?path=${encodeURIComponent(path)}`)).status).toBe(404);
    expect((await call("projects/..%2Fagent")).status).toBe(404);
    expect((await send("DELETE", `projects/${id}`)).status).toBe(204);
    expect((await call(`projects/${id}`)).status).toBe(404);
  });
});
