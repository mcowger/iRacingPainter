/** What the web server's routes share. */
import { decodeImage } from "../core/image.ts";
import { decodeSpec } from "../core/mip.ts";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Refuse other sites' pages. */
export function guard(request: Request, url: URL) {
  const origin = request.headers.get("origin");
  if (origin === null) return;
  const from = URL.parse(origin);
  if (!from || from.host !== URL.parse(`${from.protocol}//${request.headers.get("host") ?? url.host}`)?.host)
    throw new HttpError(403, "cross-origin request");
}

export function compressed(bytes: Uint8Array, headers: Record<string, string> = {}): Response {
  return new Response(Bun.gzipSync(bytes as Uint8Array<ArrayBuffer>, { level: 1 }), {
    headers: { "content-type": "application/octet-stream", "content-encoding": "gzip", ...headers },
  });
}

/** Decode a paint to plain RGB, so the browser needs no TGA or TIFF support. */
export async function pixels(bytes: Uint8Array): Promise<Response> {
  const image = await decodeImage(bytes).catch((error) => {
    throw new HttpError(422, `cannot read image: ${error.message}`);
  });
  return compressed(image.data, { "x-width": String(image.width), "x-height": String(image.height) });
}

/** Decode a spec map to plain RGBA. */
export async function specPixels(bytes: Uint8Array): Promise<Response> {
  const spec = await decodeSpec(bytes).catch((error) => {
    throw new HttpError(422, `cannot read spec map: ${error.message}`);
  });
  return compressed(spec.data, { "x-width": String(spec.width), "x-height": String(spec.height) });
}
