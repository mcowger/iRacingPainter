import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Engine, EngineEnv } from "../../livery/types.ts";
import { imageContent } from "../images.ts";

export interface Options {
  engine: Engine;
  env(): EngineEnv;
  cars(): { id: string; name: string }[];
}

export interface Context extends Options {
  input(path: string): Promise<string>;
  output(path: string): Promise<string>;
  local(path: string): string;
  car(id: string): string;
}

export function context(options: Options): Context {
  const root = resolve(process.env.IRPAINT_MCP_ROOT || process.cwd());
  async function file(path: string, write: boolean) {
    const local = relative(root, resolve(root, path));
    const parts = local.split(sep);
    if (isAbsolute(path) || !local || parts[0] === ".." || isAbsolute(local))
      throw new Error("Expected a file path relative to the MCP workspace");
    let current = root;
    for (const [i, part] of parts.entries()) {
      current = join(current, part);
      const last = i === parts.length - 1;
      const info = await lstat(current).catch((error) => {
        if (!write || error.code !== "ENOENT") throw error;
      });
      if (!info) {
        if (!last) await mkdir(current, { recursive: true });
      } else if (last ? !info.isFile() : !info.isDirectory()) {
        throw new Error(
          `Expected a regular workspace ${last ? "file" : "directory"}, not a link or other file type: ${path}`,
        );
      }
    }
    return current;
  }
  return {
    ...options,
    input: (path: string) => file(path, false),
    output: (path: string) => file(path, true),
    local: (path: string) => relative(root, path).split(sep).join("/"),
    car(id: string) {
      if (!options.cars().some((car) => car.id === id))
        throw new Error(`Unknown car: ${id}. Call list_cars for valid IDs.`);
      return id;
    },
  };
}

export async function result(data: object, images: string[] = []): Promise<CallToolResult> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }, ...(await Promise.all(images.map(imageContent)))],
    structuredContent: data as Record<string, unknown>,
  };
}
