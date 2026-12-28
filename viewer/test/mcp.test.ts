import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { encodeImage } from "../src/core/image.ts";

for (const { web, override } of [
  { web: false, override: false },
  { web: true, override: true },
]) {
  test(`MCP ${web ? "with web" : "alone"} uses ${override ? "IRPAINT_MCP_ROOT" : "the working directory"} without a project or model`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "irpaint-mcp-"));
    const cwd = join(scratch, "cwd");
    const root = override ? join(scratch, "workspace") : cwd;
    mkdirSync(cwd);
    if (override) mkdirSync(root);
    const child = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "../src/cli/main.ts"),
        "--mcp",
        ...(web ? ["--web"] : []),
        "--port",
        "0",
        "--data",
        join(scratch, "missing.irpack"),
        "--ai-dir",
        join(scratch, "ai"),
      ],
      {
        env: { ...process.env, IRPAINT_MCP_ROOT: override ? root : undefined },
        cwd,
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    const client = new Client({ name: "irpaint-test", version: "1" });
    try {
      const { value } = await child.stdout.getReader().read();
      const origin = new TextDecoder().decode(value).match(/http:\/\/[\d.]+:\d+/)![0];
      expect((await (await fetch(`${origin}/api/health`)).json()).pid).toBe(child.pid);
      for (const path of ["/", "/api/cars"]) expect((await fetch(origin + path)).status).toBe(web ? 200 : 404);
      if (!web) expect((await fetch(`${origin}/api/ai/projects`)).status).toBe(404);
      const url = new URL("/api/ai/mcp", origin);
      expect((await fetch(url, { method: "POST", headers: { origin: "https://other.example" } })).status).toBe(403);
      await client.connect(new StreamableHTTPClientTransport(url));
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("build_paint");
      for (const name of ["write", "read", "codemode", "project_info", "delete_file"])
        expect(tools).not.toContain(name);
      const skill = (await client.readResource({ uri: "irpaint://skills/livery-design" })).contents[0];
      if (!("text" in skill)) throw new Error("Expected a Markdown skill");
      expect(skill.text).toContain("CARBON");
      expect(skill.text).not.toContain("project_info");
      const prompt = await client.getPrompt({
        name: "design_livery",
        arguments: { car: "test", brief: "red stripes" },
      });
      expect(prompt.messages[0].content).toMatchObject({ type: "text", text: expect.stringContaining("red stripes") });
      const image = await encodeImage({ width: 16, height: 16, data: new Uint8Array(16 * 16 * 3).fill(120) }, ".png");
      await Bun.write(join(root, "art.png"), image);
      await Bun.write(join(scratch, "outside.png"), image);
      symlinkSync(scratch, join(root, "link"), "dir");
      const diff = (output: string) =>
        client.callTool({ name: "diff_images", arguments: { first: "art.png", second: "art.png", output } });
      const reply = await diff("out/diff.png");
      expect(reply.structuredContent).toEqual({ output: "out/diff.png", share: 0 });
      expect(reply.content).toContainEqual(expect.objectContaining({ type: "image", mimeType: "image/png" }));
      expect(await Bun.file(join(root, "out/diff.png")).exists()).toBe(true);
      for (const path of ["../outside.png", "link/outside.png", join(scratch, "outside.png")]) {
        expect((await client.callTool({ name: "image_colors", arguments: { path } })).isError).toBe(true);
        expect((await diff(path)).isError).toBe(true);
      }
      expect(image).toEqual(await Bun.file(join(scratch, "outside.png")).bytes());
      expect(
        await Bun.file(join(scratch, "ai/projects"))
          .stat()
          .catch(() => null),
      ).toBeNull();
    } finally {
      await client.close();
      child.kill();
      await child.exited;
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 15000);
}
