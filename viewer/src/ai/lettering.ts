/** Text in a Google Font as the same outlines trace_image gives. */
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import ClipperLib, { type PolyNode } from "clipper-lib";
import * as opentype from "opentype.js";
import { type Outline, outlined } from "./artwork.ts";

const SIZE = 400; // pixels per em
const MARGIN = 4;
const CURVE_STEPS = 8;
const FETCH_MS = 30_000;
const LIST_MS = 30 * 24 * 60 * 60 * 1000; // how long the list of families is kept
export const CATEGORIES = ["Display", "Handwriting", "Monospace", "Sans Serif", "Serif"];

export interface Lettering {
  text: string;
  font: string;
  weight?: number;
  italic?: boolean;
  letterSpacing?: number; // in em
}

type Point = [number, number];

interface Command {
  type: "M" | "L" | "Q" | "C" | "Z";
  x: number;
  y: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** A request to Google Fonts. Without a browser's user agent, it answers with plain TrueType. */
function get(url: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(FETCH_MS);
  return fetch(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { "user-agent": "irpaint" },
  });
}

interface Family {
  family: string;
  category: string;
  popularity: number; // rank, 1 is the most used
  fonts: Record<string, unknown>; // by style, such as "400" or "700i"
}

/** Every family, from the list behind fonts.google.com, which needs no key. */
async function families(cache: string, signal?: AbortSignal): Promise<Family[]> {
  const path = join(cache, "fonts", "families.json");
  const kept = await stat(path).catch(() => undefined);
  if (kept && Date.now() - kept.mtimeMs < LIST_MS) return Bun.file(path).json();
  const response = await get("https://fonts.google.com/metadata/fonts", signal);
  if (!response.ok) throw new Error(`could not get the list of Google Fonts (${response.status})`);
  // The answer may start with a line that stops it from being run as a script.
  const { familyMetadataList } = JSON.parse((await response.text()).replace(/^\)\]\}'?\n/, "")) as {
    familyMetadataList: Family[];
  };
  const list = familyMetadataList.map(({ family, category, popularity, fonts }) => ({
    family,
    category,
    popularity,
    fonts,
  }));
  await mkdir(join(cache, "fonts"), { recursive: true });
  await Bun.write(path, JSON.stringify(list));
  return list;
}

export interface FontQuery {
  query?: string; // part of the family name
  category?: string;
  weight?: number;
  italic?: boolean;
  limit?: number;
}

/** Matching families, the most used first, with the styles each has. */
export async function searchFonts(
  { query = "", category, weight, italic, limit = 20 }: FontQuery,
  cache: string,
  signal?: AbortSignal,
) {
  const part = query.toLowerCase();
  const found = (await families(cache, signal)).filter(
    (f) =>
      f.family.toLowerCase().includes(part) &&
      (!category || f.category === category) &&
      Object.keys(f.fonts).some(
        (style) => (!weight || parseInt(style, 10) === weight) && (!italic || style.endsWith("i")),
      ),
  );
  return {
    matches: found.length,
    fonts: found
      .sort((a, b) => a.popularity - b.popularity)
      .slice(0, limit)
      .map((f) => ({ family: f.family, category: f.category, styles: Object.keys(f.fonts) })),
  };
}

/** The font file, kept in `cache` once downloaded. Only its name and style are sent to Google. */
async function fontFile({ font, weight = 400, italic = false }: Lettering, cache: string, signal?: AbortSignal) {
  if (!/^[A-Za-z0-9 ]{1,60}$/.test(font))
    throw new Error("font is a Google Fonts family name, such as Racing Sans One");
  const path = join(cache, "fonts", `${font}-${weight}${italic ? "i" : ""}.ttf`);
  if (await Bun.file(path).exists()) return Bun.file(path).arrayBuffer();
  const css = await get(
    `https://fonts.googleapis.com/css2?family=${font.replaceAll(" ", "+")}:ital,wght@${+italic},${weight}`,
    signal,
  );
  if (css.status === 400) throw new Error(`Google Fonts has no ${font} at weight ${weight}${italic ? " italic" : ""}`);
  const url = css.ok && /url\((https:\/\/fonts\.gstatic\.com\/[^)]+\.ttf)\)/.exec(await css.text())?.[1];
  if (!url) throw new Error(`could not get ${font} from Google Fonts (${css.status})`);
  const response = await get(url, signal);
  if (!response.ok) throw new Error(`could not download ${font} (${response.status})`);
  const bytes = await response.arrayBuffer();
  await mkdir(join(cache, "fonts"), { recursive: true });
  await Bun.write(path, bytes);
  return bytes;
}

/** Each closed contour of a path as a polygon. */
function contours(commands: Command[]): Point[][] {
  const found: Point[][] = [];
  let points: Point[] = [];
  let at: Point = [0, 0];
  for (const c of commands) {
    if (c.type === "M") found.push((points = []));
    if (c.type === "Q" || c.type === "C") {
      for (let i = 1; i <= CURVE_STEPS; i++) {
        const t = i / CURVE_STEPS,
          u = 1 - t;
        const along = (from: number, a: number, b: number, to: number) =>
          c.type === "Q"
            ? u * u * from + 2 * u * t * a + t * t * to
            : u * u * u * from + 3 * u * u * t * a + 3 * u * t * t * b + t * t * t * to;
        points.push([along(at[0], c.x1, c.x2, c.x), along(at[1], c.y1, c.y2, c.y)]);
      }
    } else if (c.type !== "Z") points.push([c.x, c.y]);
    if (c.type !== "Z") at = [c.x, c.y];
  }
  return found.filter((p) => p.length > 2);
}

// Clipper works in integers.
const SCALE = 1000;

/**
 * Many fonts build a glyph from strokes that overlap, so the contours are merged by the nonzero rule that fonts are
 * drawn with, giving outlines that do not cross and the holes of each.
 */
function merged(all: Point[][], color: string): Outline[] {
  const clipper = new ClipperLib.Clipper();
  clipper.AddPaths(
    all.map((points) => points.map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) }))),
    ClipperLib.PolyType.ptSubject,
    true,
  );
  const tree = new ClipperLib.PolyTree();
  clipper.Execute(
    ClipperLib.ClipType.ctUnion,
    tree,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero,
  );
  const points = (node: PolyNode) => node.Contour().map((p): Point => [p.X / SCALE, p.Y / SCALE]);
  const found: Outline[] = [];
  // Outer outlines before whatever sits in their holes, which is the order to draw them in.
  const visit = (outer: PolyNode) => {
    found.push({ color, points: points(outer), holes: outer.Childs().map(points) });
    for (const hole of outer.Childs()) hole.Childs().forEach(visit);
  };
  tree.Childs().forEach(visit);
  return found;
}

export async function lettering(options: Lettering, color: string, cache: string, signal?: AbortSignal) {
  const font = opentype.parse(await fontFile(options, cache, signal));
  const missing = [...options.text].filter((c) => c !== " " && !font.charToGlyphIndex(c));
  if (missing.length) throw new Error(`${options.font} has no glyph for ${[...new Set(missing)].join(" ")}`);
  const layout = { letterSpacing: options.letterSpacing };
  const box = font.getPath(options.text, 0, 0, SIZE, layout).getBoundingBox();
  if (!(box.x2 > box.x1)) throw new Error("the text has nothing to draw");
  const width = Math.ceil(box.x2 - box.x1) + 2 * MARGIN;
  const height = Math.ceil(box.y2 - box.y1) + 2 * MARGIN;
  const path = font.getPath(options.text, MARGIN - box.x1, MARGIN - box.y1, SIZE, layout);

  const outlines = merged(contours(path.commands as Command[]), color);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}">` +
    `<path fill="${color}" d="${path.toPathData(2)}"/></svg>`;
  return { svg, ...outlined(outlines, width, height) };
}
