import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const layer = z.object({
  name: z.string().trim().min(1),
  source: z.string().min(1),
  visible: z.boolean(),
  locked: z.boolean(),
  opacity: z.number().min(0).max(1),
});
type Layer = z.infer<typeof layer>;
export type LayerChange = Pick<Layer, "name"> & Partial<Omit<Layer, "name">> & { index?: number };

// Keep the editable stack (including hidden sources) and the runnable module in one atomic version snapshot.
const HEADER = "// irpaint layers v1: ";
function moduleSource(layers: Layer[]) {
  const active = layers
    .filter((l) => l.visible && l.opacity > 0)
    .map(
      ({ name, opacity, source }) =>
        `{name:${JSON.stringify(name)}, opacity:${opacity}, paint:async (car, lib) => {\n${source}\n}},`,
    );
  const metadata = JSON.stringify(layers).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return `${HEADER}${metadata}
export const CARBON = [24, 24, 24];
export default (car, lib) => lib.compose(car, [
${active.join("\n")}
]);
`;
}

async function stack(dir: string) {
  const file = Bun.file(join(dir, "design.ts"));
  if (!(await file.exists())) return [];
  const text = await file.text();
  if (!text.startsWith(HEADER)) return null;
  return layer.array().parse(JSON.parse(text.slice(HEADER.length, text.indexOf("\n"))));
}

export async function protectDesign(dir: string) {
  const file = Bun.file(join(dir, "design.ts"));
  if ((await file.exists()) && (await file.slice(0, HEADER.length).text()) === HEADER)
    throw new Error("Use the layer tools to change this design, or restore a version in the page.");
}

function find(layers: Layer[], name: string) {
  const index = layers.findIndex((l) => l.name === name);
  if (index < 0) throw new Error(`No layer named ${name}`);
  return index;
}

function summary(layers: Layer[]) {
  return {
    layers: layers.map(({ name, visible, locked, opacity }, index) => ({ name, visible, locked, opacity, index })),
  };
}

export async function listLayers(dir: string, name?: string) {
  const layers = await stack(dir);
  if (!layers) return { legacy: true, message: "Edit this existing design.ts directly." };
  if (name === undefined) return summary(layers);
  const index = find(layers, name);
  return { ...layers[index], index };
}

export function changeLayer(dir: string, action: "add" | "edit" | "remove" | "set", change: LayerChange) {
  const path = join(dir, "design.ts");
  return withFileMutationQueue(path, async () => {
    const layers = await stack(dir);
    if (!layers) throw new Error("This is a legacy design. Edit design.ts directly.");
    const name = layer.shape.name.parse(change.name);
    const adding = action === "add";
    if (adding && layers.some((l) => l.name === name)) throw new Error(`Layer ${name} already exists`);
    const old = adding ? layers.length : find(layers, name);
    const previous = layers[old];
    const { locked, visible, opacity } = change;
    if (
      previous?.locked &&
      !(
        action === "set" &&
        locked === false &&
        visible === undefined &&
        opacity === undefined &&
        change.index === undefined
      )
    )
      throw new Error(`Layer ${name} is locked. Unlock it separately first.`);
    if (!adding) layers.splice(old, 1);
    if (action !== "remove") {
      const index = change.index ?? old;
      if (!Number.isInteger(index) || index < 0 || index > layers.length)
        throw new Error(`index must be 0 to ${layers.length}`);
      layers.splice(
        index,
        0,
        layer.parse({
          name,
          source: adding || action === "edit" ? change.source : previous.source,
          visible: visible ?? previous?.visible ?? true,
          locked: locked ?? previous?.locked ?? false,
          opacity: opacity ?? previous?.opacity ?? 1,
        }),
      );
    }
    const temp = join(dir, `.design.${crypto.randomUUID()}.part`);
    try {
      await writeFile(temp, moduleSource(layers));
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
    return summary(layers);
  });
}

export async function previewLayer<T>(dir: string, name: string, build: (design: string, out: string) => Promise<T>) {
  const layers = await stack(dir);
  if (!layers) throw new Error("This design has no layers");
  const target = layers[find(layers, name)];
  const stem = join(dir, `.preview.${crypto.randomUUID()}`);
  const design = `${stem}.ts`;
  try {
    await writeFile(design, moduleSource([{ ...target, visible: true }]));
    return await build(design, stem);
  } finally {
    await Promise.all([rm(design, { force: true }), rm(stem, { recursive: true, force: true })]);
  }
}
