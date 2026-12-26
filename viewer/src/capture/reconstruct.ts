// Offline reconstruction from paired Paint Shop captures. Never writes to the input or a car pack.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { decodePng, encodePng, type Picture } from "./image";
import {
  additionalNumbers,
  checkSize,
  numberMask,
  numberPair,
  numberTemplates,
  reconstruct,
  stampView,
  type Region,
  type StampView,
} from "./number-overlay";

const ACCEPT_SECONDARY = 0.55;
const SIDES = ["orbit0_00", "orbit0_06"];
const ROOFS = ["orbit0_00", "orbit0_02", "orbit0_04"];

async function readView(dir: string) {
  const [black, white, stampedBlack, stampedWhite] = await Promise.all(
    ["black-00", "white-00", "black-10", "white-10"].map(async (name) =>
      decodePng(await Bun.file(join(dir, `${name}.png`)).bytes()),
    ),
  );
  return stampView({ black, white, stampedBlack, stampedWhite });
}

function assess(actual: Picture, clean: Picture, prediction: Picture, mask: Uint8Array) {
  checkSize(clean, actual);
  let pixels = 0,
    total = 0,
    large = 0,
    changed = 0,
    signal = 0;
  for (let p = 0; p < mask.length; p++) {
    let peak = 0,
      delta = 0,
      sum = 0;
    for (let i = p * 3; i < p * 3 + 3; i++) {
      const error = Math.abs(prediction.data[i] - actual.data[i]);
      peak = Math.max(peak, error);
      sum += error;
      delta = Math.max(delta, Math.abs(clean.data[i] - actual.data[i]), Math.abs(prediction.data[i] - clean.data[i]));
    }
    if (delta <= 10) continue;
    changed++;
    signal += sum;
    if (mask[p]) {
      pixels++;
      total += sum;
      if (peak > 20) large++;
    }
  }
  if (!pixels || total > pixels * 3 * 5 || large > pixels * 0.1 || signal > changed * 3 * 5)
    throw new Error("held-out paint does not agree with reconstruction");
  return { pixels, meanError: total / (3 * pixels), large, allStampsMeanError: signal / (3 * changed) };
}

function verifyRepeat(clean: Picture, repeat: Picture) {
  checkSize(clean, repeat);
  let errors = 0;
  for (let i = 0; i < clean.data.length; i++) if (Math.abs(clean.data[i] - repeat.data[i]) > 10) errors++;
  if (errors > clean.data.length * 0.0001) throw new Error("camera or paint changed between repeated frames");
}

interface ViewReport {
  regions: Omit<Region, "pixels">[];
  review: Omit<Region, "pixels">[];
  validation: "repeat only" | { pixels: number; meanError: number; large: number; allStampsMeanError: number };
}

function bounds({ x, y, width, height }: Region) {
  return { x, y, width, height };
}

async function renderView(
  input: string,
  output: string,
  view: StampView,
  candidates: { region: Region; score: number }[],
  primary?: Region,
  opposite: { region: Region; score: number }[] = [],
): Promise<ViewReport> {
  const regions: Region[] = [];
  const review: ViewReport["review"] = [];
  for (const { region, score } of candidates) {
    // A wheel can occlude part of a repeated lower number. Require a strong counterpart
    // at the same height on the opposite side before accepting a partial glyph.
    const corroborated =
      primary &&
      score >= 0.48 &&
      opposite.some(
        (other) =>
          other.score >= 0.75 &&
          Math.abs(other.region.y - region.y) < other.region.height * 0.4 &&
          region.height >= other.region.height / 3 &&
          region.height <= other.region.height &&
          region.width >= other.region.width / 3 &&
          region.width <= other.region.width,
      );
    // In an overhead shot, a door marking can be foreshortened. Compare its scale to the
    // roof in this frame rather than accepting small badges on the hood.
    const door =
      !primary &&
      regions.length > 0 &&
      score >= 0.48 &&
      region.pixels.length >= regions[0].pixels.length * 0.15 &&
      region.y > regions[0].y + regions[0].height;
    if (score >= ACCEPT_SECONDARY || corroborated || door) regions.push(region);
    else review.push(bounds(region));
  }
  if (primary) regions.unshift(primary);
  else {
    if (!regions.length) throw new Error(`no roof match at ${input}`);
    // Door digits can also be visible in a roof shot. Do not accept a lone foreshortened door.
    if (regions[0].pixels.length < view.calibration.black.width * view.calibration.black.height * 0.005)
      throw new Error(`no dominant roof number at ${input}`);
  }
  const mask = numberMask(view, regions);
  const { black, white } = view.calibration;
  const rgb = new Uint8Array(black.data.length);
  for (let p = 0; p < mask.length; p++) if (mask[p]) rgb.fill(255, p * 3, p * 3 + 3);
  const busy = Bun.file(join(input, "busy-00.png"));
  const stamped = Bun.file(join(input, "busy-10.png"));
  const hasBusy = await busy.exists();
  if (hasBusy !== (await stamped.exists())) throw new Error("incomplete held-out paint pair");
  const clean = hasBusy ? decodePng(await busy.bytes()) : white;
  const { on, off } = reconstruct(view, clean, mask);
  const validation = hasBusy ? assess(decodePng(await stamped.bytes()), clean, on, mask) : null;
  if (!hasBusy)
    for (const [name, pic] of [
      ["white", white],
      ["black", black],
    ] as const) {
      verifyRepeat(pic, decodePng(await Bun.file(join(input, `${name}-repeat.png`)).bytes()));
    }
  await mkdir(output);
  for (const [name, image] of [
    ["mask", { ...black, data: rgb }],
    ["on", on],
    ["off", off],
  ] as const)
    await Bun.write(join(output, `${name}.png`), encodePng(image));
  return { regions: regions.map(bounds), review, validation: validation ?? "repeat only" };
}

export async function reconstructCapture(input: string, output: string) {
  if (existsSync(output)) throw new Error(`${output} exists; choose a fresh output`);
  const views: [StampView, StampView] = await Promise.all([
    readView(join(input, SIDES[0])),
    readView(join(input, SIDES[1])),
  ]);
  const pair = numberPair(...views);
  const templates = numberTemplates(views, pair.regions);
  const stage = await mkdtemp(`${output}.tmp-`);
  try {
    const report: Record<string, ViewReport> = {};
    const extras = views.map((view, i) => additionalNumbers(view, templates, pair.regions[i]));
    for (const [i, side] of SIDES.entries()) {
      report[side] = await renderView(
        join(input, side),
        join(stage, side),
        views[i],
        extras[i],
        pair.regions[i],
        extras[1 - i],
      );
    }
    const roof = join(input, "roof");
    if (existsSync(roof)) {
      const areas = [];
      for (const side of ROOFS) {
        const dir = join(roof, side),
          view = await readView(dir);
        const name = `roof-${side}`;
        report[name] = await renderView(dir, join(stage, name), view, additionalNumbers(view, templates));
        const { width, height } = report[name].regions[0];
        areas.push(width * height);
      }
      if (Math.max(...areas) > 2 * Math.min(...areas)) throw new Error("inconsistent number size across roof views");
    }
    const summary = {
      input,
      score: pair.score,
      review: Object.values(report).some((v) => v.review.length > 0),
      views: report,
    };
    await Bun.write(join(stage, "report.json"), JSON.stringify(summary, null, 2));
    await rename(stage, output);
    return summary;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [out, ...inputs] = Bun.argv.slice(2);
  if (!out || !inputs.length)
    throw new Error("usage: bun src/capture/reconstruct.ts <new output directory> <capture>...");
  await mkdir(out);
  for (const [i, input] of inputs.entries()) {
    const dir = join(out, String(i));
    try {
      const result = await reconstructCapture(resolve(input), dir);
      if (result.review && !process.exitCode) process.exitCode = 2;
      console.log(
        JSON.stringify({
          input,
          dir,
          score: result.score,
          views: Object.keys(result.views).length,
          review: result.review,
        }),
      );
    } catch (error) {
      console.error(JSON.stringify({ input, review: error instanceof Error ? error.message : String(error) }));
      process.exitCode = 1;
    }
  }
}
