/** AI mode against a fake OpenAI-compatible model and a fake engine. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import type { ChatEntry, Project, ProjectEvent } from "../src/ai/api.ts";
import { forModel, prunedImages } from "../src/ai/images.ts";
import { Models } from "../src/ai/models.ts";
import { Projects } from "../src/ai/projects.ts";
import { createAi } from "../src/ai/routes.ts";
import { decodeImage, encodeImage } from "../src/core/image.ts";
import type { Engine } from "../src/livery/types.ts";

const KEY = "sk-test-SECRET-0123456789";
const scratch = mkdtempSync(join(tmpdir(), "irpaint-ai-"));
const dir = join(scratch, "ai");

const rgb = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 3).fill(120) };
const png = await encodeImage(rgb, ".png") as Uint8Array<ArrayBuffer>;
const tga = new Uint8Array(18 + 1024 * 1024 * 3);
tga.set([0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0, 4, 24, 0x20]);

const engine: Engine = {
  describeCar: async (carId) => ({ carId }),
  async buildPaint({ out }) {
    mkdirSync(out, { recursive: true });
    const write = (name: string, bytes: Uint8Array) => (writeFileSync(join(out, name), bytes), join(out, name));
    return {
      paint: write("car.tga", tga), spec: write("car_spec.tga", tga), previews: [write("sheet.png", png)],
      missedOverlay: write("missed.png", png), report: { paintable: 1, missed: 0, mirror: { pairs: 0, median: 0, mean: 0, p90: 0 } },
      log: "",
    };
  },
  renderPaint: async ({ out }) => (writeFileSync(out, png), [out]),
  orthoView: async ({ out }) => (writeFileSync(out, png), out),
};

/**
 * The model. The last user text picks what it does: "run <command>" calls bash, "tool <name> <json>" calls that
 * tool, "build" writes design.ts and builds it, "stall" stops partway through its reply, anything else is echoed. After a tool result it answers with the user texts it has seen.
 */
const requests: any[] = [];
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = await request.json() as any;
    requests.push(body);
    const text = (m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join("");
    const users = body.messages.filter((m: any) => m.role === "user" && text(m) && !text(m).startsWith("Attached image"));
    const asked: string = text(users.at(-1));
    const after = body.messages.slice(body.messages.lastIndexOf(users.at(-1)) + 1);
    const results = after.filter((m: any) => m.role === "tool").length;
    const call = (name: string, args: object) => ({
      tool_calls: [{ index: 0, id: `call_${crypto.randomUUID()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    });
    if (asked === "stall") {
      const part = { id: "x", object: "chat.completion.chunk", model: "fake", choices: [{ index: 0, delta: { role: "assistant", content: "par" } }] };
      return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`)) }),
        { headers: { "content-type": "text/event-stream" } });
    }
    let delta: object;
    const tool = /^tool (\w+) (.*)$/s.exec(asked);
    if (tool && !results) delta = call(tool[1], JSON.parse(tool[2]));
    else if (asked.startsWith("run ") && !results) delta = call("bash", { command: asked.slice(4) });
    else if (asked.split("\n")[0] === "build" && results === 0) delta = call("write", { path: "design.ts", content: "// design\n" });
    else if (asked.split("\n")[0] === "build" && results === 1) delta = call("build_paint", {});
    else delta = { content: `heard: ${users.map(text).join(" | ")}` };
    const chunk = (value: object) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "fake", ...value })}\n\n`;
    return new Response(
      chunk({ choices: [{ index: 0, delta: { role: "assistant", ...delta } }] }) +
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] }) +
        chunk({ choices: [], usage: asked.startsWith("long ")
          ? { prompt_tokens: 250_000, completion_tokens: 10, total_tokens: 250_010 }
          : { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

mkdirSync(join(dir, "skills", "mine"), { recursive: true });
writeFileSync(join(dir, "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: A skill the user added.\n---\nText.\n");
mkdirSync(join(dir, "agent"), { recursive: true });
writeFileSync(join(dir, "agent", "models.json"), JSON.stringify({ providers: { fake: {
  baseUrl: `http://127.0.0.1:${model.port}/v1`, api: "openai-completions", apiKey: "unused",
  models: [
    { id: "fake", input: ["text", "image"], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    { id: "blind", input: ["text"] },
    { id: "wide", input: ["text", "image"], contextWindow: 1_000_000 },
  ],
} } }));

const options = {
  dir, engine, env: (cache: string) => ({ pack: "unused", cache }), hasCar: (id: string) => id === "testcar", stallMs: 2000,
};
let ai = await createAi(options);
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 100 * 1024 * 1024, fetch: (r) => ai.handle(r) });
const base = () => `http://127.0.0.1:${server.port}/api/ai/`;

const call = (path: string, init: RequestInit = {}) => fetch(base() + path, { headers: { "x-irpaint": "1" }, ...init });
const send = (method: string, path: string, value?: unknown) =>
  call(path, { method, body: value === undefined ? undefined : JSON.stringify(value) });
const get = async (id: string) => await (await call(`projects/${id}`)).json() as Project;
const create = async (name: string) => (await (await send("POST", "projects", { name, car: "testcar" })).json() as Project).id;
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
const idle = (id: string) => until(async () => {
  const project = await get(id);
  return !project.running && project;
});
const last = (p: Project) => p.transcript.at(-1)!;
const alive = (pidFile: string) => {
  try {
    process.kill(Number(readFileSync(pidFile, "utf8")), 0);
    return true;
  } catch {
    return false;
  }
};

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
    expect(state.models.filter((m: any) => m.provider === "fake").map((m: any) => m.id)).toEqual(["fake", "wide"]);
    expect(state.providers.find((p: any) => p.id === "fake").configured).toBe(true);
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
    const shown = events.flatMap((e) => e.type === "entry" ? [e.entry] : []);
    expect([...new Set(shown.map((e) => e.id))]).toEqual(project.transcript.map((e) => e.id));
    const system = JSON.stringify(requests.at(-1).messages[0]);
    expect(system).toContain("iracing-livery-design");
    expect(system).toContain("A skill the user added.");
    // The render reached the model as an image.
    expect(JSON.stringify(requests.at(-1).messages)).toContain("data:image/png;base64,");

    expect((await call(`projects/${id}/file?path=${build.images[0]}`)).headers.get("content-type")).toBe("image/png");
    expect((await call(`projects/${id}/pixels?version=1&kind=spec`)).headers.get("x-width")).toBe("1024");

    await send("PUT", "settings", { customerId: "123456" });
    const zip = unzipSync(await (await call(`projects/${id}/versions/1/download`)).bytes());
    expect(Object.keys(zip).sort()).toEqual([
      "README.txt", "car_123456.tga", "car_spec_123456.mip", "car_spec_123456.tga", "design.ts", "previews/sheet.png",
    ]);
    await send("PUT", "settings", { customerId: "" });

    const design = join(dir, "projects", id, "design.ts");
    writeFileSync(design, "changed");
    expect((await send("POST", `projects/${id}/versions/1/restore`)).status).toBe(204);
    expect(readFileSync(design, "utf8")).toBe("// design\n");
  }, 20_000);

  test("a printed key is redacted from the chat and the session", async () => {
    const id = await create("secret");
    await message(id, `run cat ${join(dir, "agent", "auth.json")}`);
    const project = await idle(id);
    expect(project.transcript.find((e) => e.tool)!.text).toContain("[redacted]");
    expect(JSON.stringify(project)).not.toContain(KEY);
    const sessions = join(dir, "projects", id, "session");
    for (const name of readdirSync(sessions)) expect(readFileSync(join(sessions, name), "utf8")).not.toContain(KEY);
  }, 20_000);

  test("steers, stops with its child processes, and runs two projects at once", async () => {
    const [a, b] = [await create("a"), await create("b")];
    const pid = join(scratch, "pid");
    await message(a, `run echo $$ > ${pid}; sleep 30`);
    await until(() => existsSync(pid) && readFileSync(pid, "utf8"));
    await message(b, "hello from b");
    expect(last(await idle(b)).text).toBe("heard: hello from b");
    expect((await get(a)).running).toBe(true);
    expect((await send("POST", `projects/${a}/stop`)).status).toBe(204);
    expect((await get(a)).running).toBe(false);
    await until(() => !alive(pid));

    await message(a, "run sleep 1");
    await until(async () => (await get(a)).transcript.some((e: ChatEntry) => e.tool?.summary === "sleep 1"));
    await message(a, "make it blue");
    const steered = await idle(a);
    expect(last(steered).text).toEndWith("run sleep 1 | make it blue");
  }, 20_000);

  test("resumes after a restart that cut off a tool call", async () => {
    const id = await create("resume");
    const pid = join(scratch, "pid2");
    await message(id, `run echo $$ > ${pid}; sleep 30`);
    await until(() => existsSync(pid) && readFileSync(pid, "utf8"));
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
    expect(last(resumed).text).toEndWith("sleep 30 | carry on");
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
    const code = `const info = await tools.project_info({}); const key = await tools.bash({ command: "cat ${join(dir, "agent", "auth.json")}" });
      return [info.name, info.car, key.output];`;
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
    const shot = (name: string) => ({ role: "toolResult", content: [{ type: "text", text: name }, { type: "image", data: "x".repeat(1024 * 1024) }] });
    const sent = (count: number) => prunedImages(Array.from({ length: count }, (_, i) => shot(`${i}`)))
      .map((m) => m.content[1].type === "image");
    expect(sent(12).every(Boolean)).toBe(true);
    // One over the limit drops a whole step of the oldest, and the next few change nothing more.
    expect(sent(13).indexOf(true)).toBe(6);
    expect(sent(18).indexOf(true)).toBe(6);
    expect(sent(19).indexOf(true)).toBe(12);
  });

  test("a long session is compacted well before a large model's window is full", async () => {
    await send("PUT", "settings", { provider: "fake", model: "wide" });
    const id = await create("long");
    const entries = () => readdirSync(join(dir, "projects", id, "session"))
      .flatMap((f) => readFileSync(join(dir, "projects", id, "session", f), "utf8").trim().split("\n"))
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
    const proxy = Bun.serve({ port: 0, fetch: (request) => (hits.push(new URL(request.url).pathname), new Response("no", { status: 400 })) });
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
    for (const path of ["../../agent/auth.json", "uploads/../../../agent/auth.json", "project.json", "uploads/link.png",
      join(dir, "agent", "auth.json")])
      expect((await call(`projects/${id}/file?path=${encodeURIComponent(path)}`)).status).toBe(404);
    expect((await call("projects/..%2Fagent")).status).toBe(404);
    expect((await send("DELETE", `projects/${id}`)).status).toBe(204);
    expect((await call(`projects/${id}`)).status).toBe(404);
  });
});
