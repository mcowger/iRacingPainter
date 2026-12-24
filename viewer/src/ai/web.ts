/** The web for the agent: searching it, and fetching a page or file. */
import { NodeHtmlMarkdown } from "node-html-markdown";

const TIMEOUT = 30_000;
const MAX_DOWNLOAD = 20 * 1024 * 1024;

export async function download(address: string, signal?: AbortSignal) {
  const url = new URL(address);
  // Bun's fetch also reads file: and data: URLs.
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("only http and https URLs can be fetched");
  const timeout = AbortSignal.timeout(TIMEOUT);
  const response = await fetch(url, {
    headers: { "user-agent": "irpaint" },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} from ${response.url}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_DOWNLOAD) throw new Error(`more than ${MAX_DOWNLOAD / 1024 / 1024} MB`);
    chunks.push(chunk);
  }
  const type = response.headers.get("content-type") ?? "";
  return { url: response.url, type, bytes: Buffer.concat(chunks) };
}

/** Tavily's search, which without a key is free and rate-limited. */
export async function search(query: string, limit: number, key: string | undefined, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(TIMEOUT);
  const auth: Record<string, string> = key ? { authorization: `Bearer ${key}` } : { "x-tavily-access-mode": "keyless" };
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify({ query, max_results: limit, include_images: true }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  // Tavily says in words what went wrong, such as a limit reached and what to do about it.
  if (!response.ok) throw new Error(`search failed (${response.status}): ${(await response.text()).slice(0, 1000)}`);
  const found = (await response.json()) as {
    results: { title: string; url: string; content: string }[];
    images?: string[];
  };
  return {
    results: found.results.map(({ title, url, content }) => ({ title, url, content })),
    images: found.images ?? [],
  };
}

/** A page as Markdown, with its links and pictures as full URLs so that they can be fetched in turn. */
export async function pageText(html: string, base: string): Promise<string> {
  let preview: string | undefined;
  const absolute = (attribute: string) => ({
    element(element: HTMLRewriterTypes.Element) {
      const value = element.getAttribute(attribute);
      if (value && URL.canParse(value, base)) element.setAttribute(attribute, new URL(value, base).href);
    },
  });
  const rewritten = new HTMLRewriter()
    .on("a[href]", absolute("href"))
    .on("img[src]", absolute("src"))
    .on('meta[property="og:image"]', {
      element(element) {
        const value = element.getAttribute("content");
        if (value && URL.canParse(value, base)) preview = new URL(value, base).href;
      },
    })
    .transform(html);
  const text = NodeHtmlMarkdown.translate(rewritten);
  return preview ? `Preview image: ${preview}\n\n${text}` : text;
}
