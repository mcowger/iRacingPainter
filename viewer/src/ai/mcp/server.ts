import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerArtwork } from "./artwork.ts";
import { context, type Options } from "./context.ts";
import { registerGuidance } from "./guidance.ts";
import { registerPaint } from "./paint.ts";

/** Stateless transports handle one POST each. No project, chat session or model is opened. */
export async function handleMcp(request: Request, options: Options) {
  const server = new McpServer(
    { name: "irpaint", version: "1.0.0" },
    {
      instructions:
        "Read irpaint://skills/livery-design before designing. Call list_cars for car IDs. Use your own file tools in the shared workspace. Pass paths relative to the server's working directory or IRPAINT_MCP_ROOT. build_paint executes TypeScript as the server user; only build trusted designs.",
    },
  );
  const ctx = context(options);
  registerPaint(server, ctx);
  registerArtwork(server, ctx);
  registerGuidance(server, ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  const abort = () => void server.close();
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    request.signal.throwIfAborted();
    return await transport.handleRequest(request);
  } finally {
    request.signal.removeEventListener("abort", abort);
    await server.close();
  }
}
