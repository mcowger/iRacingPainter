import { join } from "node:path";
import { decodePng, encodePng, type Picture } from "../capture/image";
import {
  additionalNumbers,
  numberMask,
  numberPair,
  numberTemplates,
  stampView,
  checkSize,
  type Region,
  type StampView,
} from "../capture/number-overlay";
import { decodeCells, CELLS, GRID } from "../mesh/read";
import type { ModelInfo } from "./model";
import { loadPaints } from "./uv";

interface Candidate {
  region: Region;
  cells: Set<number>;
  score: number;
  selected: boolean;
}

async function read(captures: string, name: string, groupDigits = true) {
  const dir = join(captures, name);
  const [paints, stampedBlack, stampedWhite, nameBlack, nameWhite] = await Promise.all([
    loadPaints(captures, name),
    ...(["black-stamps", "white-stamps", "black-name", "white-name"] as const).map(async (key) =>
      decodePng(await Bun.file(join(dir, key + ".png")).bytes()),
    ),
  ] as const);
  const black = paints.get("black")!,
    white = paints.get("white")!;
  checkSize(black, nameBlack);
  checkSize(black, nameWhite);
  return {
    view: stampView({ black, white, stampedBlack, stampedWhite }, groupDigits),
    nameBlack,
    nameWhite,
    cells: decodeCells(paints),
  };
}

function markCells(known: Uint8Array, cells: Set<number>) {
  for (const cell of cells) {
    const x = cell % GRID,
      y = Math.floor(cell / GRID);
    for (let row = Math.max(0, y - 1); row <= Math.min(GRID - 1, y + 1); row++)
      for (let col = Math.max(0, x - 1); col <= Math.min(GRID - 1, x + 1); col++) known[row * GRID + col] = 1;
  }
}

// Small trim components can match a rotated silhouette by chance, and the same
// mirror recurs across many views. Seed new islands only from legible views.
const SEED_SCORE = 0.7;
const MIN_WITNESSES = 3;

function canSeed(candidate: Candidate) {
  return (
    candidate.score >= SEED_SCORE &&
    candidate.cells.size >= 12 &&
    Math.min(candidate.region.width, candidate.region.height) >= 10
  );
}

function supported(candidate: Candidate, known: Uint8Array) {
  let hits = 0;
  for (const p of candidate.cells) hits += known[p];
  return candidate.cells.size > 0 && hits >= candidate.cells.size * 0.45;
}

export function encodeStamps(view: StampView, nameBlack: Picture, nameWhite: Picture, mask: Uint8Array) {
  const { stampedBlack, stampedWhite } = view.calibration;
  const bytes = new Uint8Array(view.difference.length * 7);
  let names = 0,
    numbers = 0;
  for (let p = 0; p < mask.length; p++) {
    const at = p * 3;
    let name = 0;
    for (let j = at; j < at + 3; j++)
      name = Math.max(
        name,
        Math.abs(stampedWhite.data[j] - nameWhite.data[j]),
        Math.abs(stampedBlack.data[j] - nameBlack.data[j]),
      );
    const driver = name >= 5;
    if (!driver && view.difference[p] < 5) continue;
    const k = p * 7;
    bytes[k] = driver ? 3 : mask[p] ? 2 : 1;
    if (driver) names++;
    else if (mask[p]) numbers++;
    for (let c = 0; c < 3; c++) {
      bytes[k + 1 + c] = (driver ? nameBlack : stampedBlack).data[at + c];
      bytes[k + 4 + c] = (driver ? nameWhite : stampedWhite).data[at + c];
    }
  }
  return { bytes, names, numbers };
}

// Establish the two side anchors first. Match rotated repeats (nose, roof and bumper) by
// agreement in paint space across cameras, then transfer the result to oblique views.
export async function bakeStamps(captures: string, output: string, info: ModelInfo) {
  const sides = ["orbit0_00", "orbit0_06"];
  const anchors: [StampView, StampView] = [
    (await read(captures, sides[0])).view,
    (await read(captures, sides[1])).view,
  ];
  const pair = numberPair(...anchors),
    templates = numberTemplates(anchors, pair.regions);
  const known = new Uint8Array(CELLS),
    votes = new Uint8Array(CELLS);
  const views = Object.keys(info.views);
  const all = new Map<string, Candidate[]>();
  for (const name of views) {
    const { view, cells } = await read(captures, name);
    const primary = pair.regions[sides.indexOf(name)];
    const hits = additionalNumbers(view, templates);
    const scores = new Map(hits.map((h) => [h.region, h.score]));
    const voted = new Uint8Array(CELLS);
    const candidates = view.regions.map((region) => {
      const selected = primary?.x === region.x && primary?.y === region.y;
      const set = new Set<number>();
      for (const p of region.pixels) if (cells[p] >= 0) set.add(cells[p]);
      const score = scores.get(region) ?? 0;
      const candidate = { region, cells: set, score, selected };
      if (selected) markCells(known, set);
      if (canSeed(candidate)) markCells(voted, set);
      return candidate;
    });
    for (let i = 0; i < CELLS; i++) votes[i] += voted[i];
    all.set(name, candidates);
  }
  const consensus = Uint8Array.from(votes, (v) => Number(v >= MIN_WITNESSES));
  for (const candidates of all.values())
    for (const c of candidates) {
      if (canSeed(c) && supported(c, consensus)) {
        for (const cell of c.cells) if (consensus[cell]) known[cell] = 1;
      }
    }
  const tileWidth = Math.ceil(info.width / 4),
    tileHeight = Math.ceil(info.height / 4),
    width = tileWidth * 5,
    height = tileHeight * Math.ceil(views.length / 5);
  const sheet = new Uint8Array(width * height * 3);
  const report = [];
  let names = false;
  for (const [index, name] of views.entries()) {
    const { view, nameBlack, nameWhite, cells } = await read(captures, name, false);
    const candidates = all.get(name)!;
    const selected = candidates.filter((c) => c.selected || supported(c, known));
    // Joined glyphs are useful for matching, not for segmentation: a neighboring
    // windshield decal can have the same baseline and height as the roof number.
    const components = view.regions.filter((region) => {
      let painted = 0,
        hits = 0;
      for (const p of region.pixels) {
        if (cells[p] < 0) continue;
        painted++;
        hits += known[cells[p]];
      }
      return painted > 0 && hits >= painted * 0.45;
    });
    const mask = numberMask(view, components);
    // Occlusion can split a digit into fragments smaller than the component threshold.
    for (let p = 0; p < cells.length; p++) {
      if (mask[p] || view.difference[p] < 24 || !known[cells[p]]) continue;
      // Stripe decoding near trim can alias an unrelated cell. Require spatial support
      // before accepting a fragment too small to have been selected as a component.
      let neighbors = 0;
      const x = p % info.width;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = Math.max(-2, -x); dx <= Math.min(2, info.width - 1 - x); dx++) {
          const q = p + dy * info.width + dx;
          if (view.difference[q] >= 24 && known[cells[q]]) neighbors++;
        }
      if (neighbors >= 4) mask[p] = 1;
    }
    const result = encodeStamps(view, nameBlack, nameWhite, mask);
    names ||= result.names > 0;
    await Bun.write(join(output, "golden", name + ".stamps"), result.bytes);
    const review = candidates
      .filter((c) => c.score >= 0.45 && !selected.includes(c))
      .map(({ region: r, score }) => ({ x: r.x, y: r.y, width: r.width, height: r.height, score }));
    report.push({ name, numbers: result.numbers, names: result.names, review });
    const startX = (index % 5) * tileWidth,
      startY = Math.floor(index / 5) * tileHeight;
    for (let y = 0; y < info.height; y += 4)
      for (let x = 0; x < info.width; x += 4) {
        const p = y * info.width + x,
          k = ((startY + y / 4) * width + startX + x / 4) * 3,
          kind = result.bytes[p * 7];
        for (let c = 0; c < 3; c++)
          sheet[k + c] =
            kind === 2
              ? c === 1
                ? 0
                : 255
              : kind === 3
                ? c === 0
                  ? 0
                  : 255
                : view.calibration.stampedWhite.data[p * 3 + c];
      }
  }
  await Bun.write(join(output, "stamps.json"), JSON.stringify({ confidence: pair.score, views: report }, null, 2));
  await Bun.write(join(output, "stamps.png"), encodePng({ width, height, data: sheet }));
  return { numbers: true, names };
}
