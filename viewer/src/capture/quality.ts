import { decodeCells, locateCells } from "../mesh/read";
import type { CaptureDiagnostics } from "./diagnostics";
import { changedPixels, type Picture } from "./image";
import { PAINT_NAMES } from "./paints";

// Good GT3 views fitted at least 8% as many cells as painted pixels. Stale
// stripes on the Cadillac fitted under 6%, or lost the white/black contrast.
const MIN_FIT = 0.06;
const ATTEMPTS = 3;

export function assessPaints(pictures: Map<string, Picture>) {
  const decoded = decodeCells(pictures);
  let painted = 0;
  for (const cell of decoded) if (cell >= 0) painted++;
  const black = pictures.get("black")!;
  const positions = locateCells(decoded, black.width);
  let fitted = 0;
  for (let i = 0; i < positions.length; i += 2) if (Number.isFinite(positions[i])) fitted++;
  // A stale black shot can leave a tiny patch with an apparently excellent fit.
  const stripes = changedPixels(pictures.get("code0")!, pictures.get("code1")!, 48);
  const fit = fitted / Math.max(1, painted);
  return { painted, stripes, fitted, fit, good: fit >= MIN_FIT && painted >= stripes / 4 };
}

export async function capturePaints(
  view: string,
  reverse: boolean,
  debug: CaptureDiagnostics,
  shoot: (paint: string, attempt: number) => Promise<Picture>,
): Promise<Map<string, Picture>> {
  const order = reverse ? PAINT_NAMES.toReversed() : PAINT_NAMES;
  let best: { pictures: Map<string, Picture>; fitted: number; attempt: number } | undefined;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    debug.context = `${view}/attempt-${attempt}`;
    debug.log(`capturing ${reverse ? "backwards" : "forwards"}; extra settling time ${attempt - 1}s per paint`);
    const pictures = new Map<string, Picture>();
    try {
      for (const paint of order) pictures.set(paint, await shoot(paint, attempt));
    } catch (error) {
      for (const [name, picture] of pictures) debug.image(name, picture);
      throw error;
    }
    const { painted, stripes, fitted, fit, good } = assessPaints(pictures);
    debug.log(
      `painted=${painted} stripe changes=${stripes} fitted=${fitted} fit=${fit.toFixed(4)} ${good ? "accepted" : "poor decode"}`,
    );
    if (good) return pictures;
    for (const [name, picture] of pictures) debug.image(name, picture);
    if (!best || fitted > best.fitted) best = { pictures, fitted, attempt };
  }
  debug.log(`poor decode after ${ATTEMPTS} attempts; keeping attempt ${best!.attempt} for processing`);
  return best!.pictures;
}
