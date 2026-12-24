import english from "../../node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz" with { type: "file" };
import coreWasm from "../../node_modules/tesseract-wasm/dist/tesseract-core.wasm" with { type: "file" };
import { createOCREngine, type OCREngine } from "tesseract-wasm";

import type { Picture } from "./image";

const SCALE = 3; // screen text is too small for Tesseract as drawn
const SINGLE_LINE = "7";

let engine: Promise<OCREngine> | undefined;

async function createEngine(): Promise<OCREngine> {
  const created = await createOCREngine({ wasmBinary: await Bun.file(coreWasm).bytes() });
  created.loadModel(Bun.gunzipSync(await Bun.file(english).bytes()));
  created.setVariable("tessedit_pageseg_mode", SINGLE_LINE);
  created.setVariable("user_defined_dpi", "300"); // or it prints a guess for every picture
  return created;
}

/** Enlarge with bilinear filtering into the RGBA layout Tesseract takes. */
function enlarge({ width, height, data }: Picture) {
  const w = width * SCALE;
  const h = height * SCALE;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, Math.max(0, (y + 0.5) / SCALE - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(width - 1, Math.max(0, (x + 0.5) / SCALE - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const o = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = data[(y0 * width + x0) * 3 + c]! * (x0 + 1 - sx) + data[(y0 * width + x1) * 3 + c]! * (sx - x0);
        const bottom = data[(y1 * width + x0) * 3 + c]! * (x0 + 1 - sx) + data[(y1 * width + x1) * 3 + c]! * (sx - x0);
        out[o + c] = top * (y0 + 1 - sy) + bottom * (sy - y0);
      }
      out[o + 3] = 255;
    }
  }
  return { data: out, width: w, height: h, colorSpace: "srgb" } as ImageData;
}

/** Read one line of text from a picture. */
export async function readLine(picture: Picture): Promise<string> {
  const ocr = await (engine ??= createEngine());
  ocr.loadImage(enlarge(picture));
  return ocr.getText().trim();
}
