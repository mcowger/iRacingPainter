/** Small helpers shared by the AI mode modules. */

export const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** A new element; text is always set as text, never as markup. */
export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const made = Object.assign(document.createElement(tag), properties);
  made.append(...children);
  return made;
}

/** A request to /api/ai. A body other than a file is sent as JSON. */
export async function call(path: string, method = "GET", body?: unknown): Promise<Response> {
  const headers: Record<string, string> = method === "GET" ? {} : { "x-irpaint": "1" };
  const raw = body instanceof Blob;
  if (body !== undefined && !raw) headers["content-type"] = "application/json";
  const response = await fetch(`/api/ai/${path}`, {
    method,
    headers,
    body: raw || body === undefined ? (body as Blob | undefined) : JSON.stringify(body),
  });
  if (!response.ok) {
    const failed = await response.json().catch(() => ({}));
    throw new Error(failed.error ?? `${response.status} ${response.statusText}`);
  }
  return response;
}

export const get = async <T>(path: string) => (await call(path)).json() as Promise<T>;
