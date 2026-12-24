/** The chat transcript. Model text only ever reaches the page as text nodes. */
import type { ChatEntry } from "../ai/api.ts";
import { element, node } from "./ai-common.ts";

const log = element("ai-log");
const viewer = element<HTMLDialogElement>("ai-image");
const rows = new Map<string, { row: HTMLElement; entry: ChatEntry }>();
const NEAR_END = 40; // pixels from the end within which the transcript follows new text

viewer.addEventListener("click", () => viewer.close());

function enlarge(src: string) {
  viewer.querySelector("img")!.src = src;
  viewer.showModal();
}

/** `code` and **bold** within a line. */
function inline(text: string): (Node | string)[] {
  return text
    .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)
    .map((part, i) =>
      i % 2 === 0
        ? part
        : part.startsWith("`")
          ? node("code", {}, part.slice(1, -1))
          : node("strong", {}, part.slice(2, -2)),
    );
}

/** The little Markdown models use: fenced code, headings, lists and paragraphs. */
function markdown(text: string): Node[] {
  const blocks: Node[] = [];
  let code: string[] | undefined;
  let paragraph: HTMLParagraphElement | undefined;
  let list: HTMLUListElement | HTMLOListElement | undefined;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      if (code) blocks.push(node("pre", {}, code.join("\n")));
      code = code ? undefined : [];
      paragraph = list = undefined;
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    const item = /^\s*(?:([-*])|\d+[.)])\s+(.*)/.exec(line);
    const heading = /^#{1,6}\s+(.*)/.exec(line);
    if (item) {
      const tag = item[1] ? "UL" : "OL";
      if (list?.tagName !== tag) blocks.push((list = node(item[1] ? "ul" : "ol")));
      list.append(node("li", {}, ...inline(item[2])));
      paragraph = undefined;
    } else if (heading) {
      blocks.push(node("h4", {}, ...inline(heading[1])));
      paragraph = list = undefined;
    } else if (!line.trim()) {
      paragraph = list = undefined;
    } else {
      if (paragraph) paragraph.append("\n");
      else blocks.push((paragraph = node("p")));
      paragraph.append(...inline(line));
      list = undefined;
    }
  }
  if (code) blocks.push(node("pre", {}, code.join("\n"))); // still being written
  return blocks;
}

function fill(row: HTMLElement, entry: ChatEntry, file: (path: string) => string) {
  const images = node(
    "div",
    { className: "images" },
    ...entry.images.map((path) => {
      const src = file(path);
      const picture = node(
        "button",
        { type: "button", className: "picture", title: path },
        node("img", { src, alt: path }),
      );
      picture.addEventListener("click", () => enlarge(src));
      return picture;
    }),
  );
  images.hidden = !entry.images.length;
  const saves = node(
    "div",
    { className: "saves" },
    ...(entry.save ?? []).map((path) => {
      const name = path.slice(path.lastIndexOf("/") + 1);
      return node("a", { href: file(path), download: name }, `Save ${name}`);
    }),
  );
  saves.hidden = !entry.save?.length;
  if (entry.role === "tool") {
    const tool = entry.tool ?? { name: "tool", summary: entry.text, done: true, error: false };
    const open = row.querySelector("details")?.open ?? false;
    const mark = node("span", { className: `mark ${tool.error ? "failed" : tool.done ? "done" : "busy"}` });
    const summary = node("summary", {}, mark, node("b", {}, tool.name), node("span", {}, tool.summary));
    row.replaceChildren(node("details", { open }, summary, node("pre", {}, entry.text)), images, saves);
  } else if (entry.role === "user") row.replaceChildren(node("p", {}, entry.text), images);
  else row.replaceChildren(...markdown(entry.text), images);
}

/** Keep the end in view, unless the reader has scrolled back. */
function following(change: () => void) {
  const follow = log.scrollHeight - log.scrollTop - log.clientHeight < NEAR_END;
  change();
  if (follow) log.scrollTop = log.scrollHeight;
}

// Pictures arrive after their rows.
log.addEventListener(
  "load",
  (event) => {
    const picture = event.target as HTMLImageElement;
    if (log.scrollHeight - log.scrollTop - log.clientHeight < NEAR_END + picture.offsetHeight)
      log.scrollTop = log.scrollHeight;
  },
  true,
);

/** Add an entry, or replace the one with its id. */
export function showEntry(entry: ChatEntry, file: (path: string) => string) {
  following(() => {
    let found = rows.get(entry.id);
    if (found) {
      const before = found.entry;
      found.entry = entry;
      if (JSON.stringify(before) === JSON.stringify(entry)) return;
    } else {
      found = { row: node("div", { className: `entry ${entry.role}` }), entry };
      rows.set(entry.id, found);
      log.append(found.row);
    }
    fill(found.row, entry, file);
  });
}

export function showError(text: string) {
  following(() => log.append(node("div", { className: "entry failure", role: "alert" }, text)));
}

export function showNote(text: string) {
  log.replaceChildren(node("p", { className: "hint" }, text));
  rows.clear();
}

export function clearChat() {
  log.replaceChildren();
  rows.clear();
}
