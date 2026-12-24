/** Images as sent to the model. Bun.Image, as pi's own resizer needs a wasm file beside a compiled binary. */

// A session keeps every picture it has shown and sends them all with each request, so they are kept small.
const MAX_SIDE = 1024;
const MAX_BYTES = 200 * 1024;
export const MAX_PIXELS = 64 * 1024 * 1024;

export type ImageType = "png" | "jpeg" | "webp" | "gif";

export function imageType(bytes: Uint8Array): ImageType | undefined {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 12)).toString("latin1");
  if (head.startsWith("\x89PNG")) return "png";
  if (head.startsWith("\xff\xd8\xff")) return "jpeg";
  if (head.startsWith("GIF8")) return "gif";
  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "webp";
}

/** The image as it is if it is small, or else scaled down and resampled as JPEG. */
export async function forModel(bytes: Uint8Array): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const type = imageType(bytes);
  if (!type) throw new Error("not a png, jpeg, webp or gif image");
  const source = () => new Bun.Image(bytes as Uint8Array<ArrayBuffer>, { maxPixels: MAX_PIXELS });
  const { width, height } = await source().metadata();
  if (width <= MAX_SIDE && height <= MAX_SIDE && bytes.length <= MAX_BYTES) return { bytes, mimeType: `image/${type}` };
  const scaled = source().resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true });
  return { bytes: await scaled.jpeg({ quality: 82 }).bytes(), mimeType: "image/jpeg" };
}

// Every request resends the session's pictures, and providers refuse requests over some tens of megabytes.
const MAX_HISTORY = 12 * 1024 * 1024; // of base64
const DROP_STEP = MAX_HISTORY / 2; // dropped in steps, so that the request's cached start rarely changes
const DROPPED = "[an earlier picture, no longer sent: view_image the file again if you need it]";

type Part = { type: string; data?: string };

/** The messages with their oldest pictures replaced by a note, once there is too much picture data. */
export function prunedImages<T>(messages: T[]): T[] {
  const parts = (message: T) => {
    const content = (message as { content?: unknown }).content;
    return Array.isArray(content) ? (content as Part[]) : [];
  };
  let total = 0;
  for (const message of messages)
    for (const part of parts(message)) if (part.type === "image") total += part.data!.length;
  let excess = Math.ceil((total - MAX_HISTORY) / DROP_STEP) * DROP_STEP;
  if (excess <= 0) return messages;
  return messages.map((message) => {
    if (excess <= 0 || !parts(message).some((p) => p.type === "image")) return message;
    const content = parts(message).map((part) => {
      if (part.type !== "image" || excess <= 0) return part;
      excess -= part.data!.length;
      return { type: "text", text: DROPPED };
    });
    return { ...message, content };
  });
}

export async function imageContent(path: string) {
  const image = await forModel(await Bun.file(path).bytes());
  return { type: "image" as const, data: Buffer.from(image.bytes).toString("base64"), mimeType: image.mimeType };
}
