/** The edit_image operations, done by ImageMagick compiled to WebAssembly. */
import {
  AlphaAction,
  Channels,
  CompositeOperator,
  DitherMethod,
  EvaluateOperator,
  type IMagickImage,
  ImageMagick,
  initializeImageMagick,
  MagickColor,
  MagickColors,
  MagickFormat,
  MagickGeometry,
  MagickReadSettings,
  Percentage,
  Point,
} from "@imagemagick/magick-wasm";
// Bun embeds the file in a compiled binary and gives its path there.
import magickWasm from "@imagemagick/magick-wasm/magick.wasm" with { type: "file" };

export const MAX_EDIT_SIDE = 4096;

export interface Operation {
  op: keyof typeof OPERATIONS;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  stretch?: boolean;
  degrees?: number;
  radius?: number;
  sigma?: number;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  hue?: number;
  levels?: number;
  color?: string;
  to?: string;
  fuzz?: number;
  opacity?: number;
  path?: string;
}

type Apply = (image: IMagickImage, o: Operation, overlay?: IMagickImage) => void;

function need<K extends keyof Operation>(o: Operation, key: K): NonNullable<Operation[K]> {
  const value = o[key];
  if (value === undefined) throw new Error(`${o.op} needs ${key}`);
  return value!;
}

const colour = (o: Operation, key: "color" | "to") => new MagickColor(need(o, key));

/** How far a colour may be from the one asked for, in percent. */
function fuzzy(image: IMagickImage, o: Operation) {
  image.colorFuzz = new Percentage(o.fuzz ?? 10);
  image.alpha(AlphaAction.Set);
}

/** A side in pixels from a fraction of the image's. */
const part = (fraction: number, size: number) => Math.max(1, Math.round(fraction * size));

export const OPERATIONS = {
  crop: (image, o) => {
    image.crop(
      new MagickGeometry(
        Math.round((o.left ?? 0) * image.width),
        Math.round((o.top ?? 0) * image.height),
        part(o.width ?? 1, image.width),
        part(o.height ?? 1, image.height),
      ),
    );
    image.resetPage();
  },
  resize: (image, o) => {
    if (!o.width && !o.height) throw new Error("resize needs width or height");
    if (Math.max(o.width ?? 0, o.height ?? 0) > MAX_EDIT_SIDE) throw new Error(`sides are at most ${MAX_EDIT_SIDE}`);
    const geometry = new MagickGeometry(o.width ?? 0, o.height ?? 0);
    geometry.ignoreAspectRatio = !!o.stretch;
    image.resize(geometry);
  },
  rotate: (image, o) => {
    image.backgroundColor = MagickColors.Transparent;
    image.alpha(AlphaAction.Set);
    image.rotate(need(o, "degrees"));
    image.resetPage();
  },
  flip_vertical: (image) => image.flip(),
  flip_horizontal: (image) => image.flop(),
  trim: (image) => {
    image.trim();
    image.resetPage();
  },
  blur: (image, o) => image.blur(o.radius ?? 0, need(o, "sigma")),
  sharpen: (image, o) => image.sharpen(o.radius ?? 0, need(o, "sigma")),
  brightness_contrast: (image, o) =>
    image.brightnessContrast(new Percentage(o.brightness ?? 0), new Percentage(o.contrast ?? 0)),
  modulate: (image, o) =>
    image.modulate(
      new Percentage(o.brightness ?? 100),
      new Percentage(o.saturation ?? 100),
      new Percentage(o.hue ?? 100),
    ),
  grayscale: (image) => image.grayscale(),
  negate: (image) => image.negate(Channels.RGB),
  posterize: (image, o) => image.posterize(need(o, "levels"), DitherMethod.No),
  remove_background: (image, o) => {
    fuzzy(image, o);
    const corners = [
      [0, 0],
      [image.width - 1, 0],
      [0, image.height - 1],
      [image.width - 1, image.height - 1],
    ];
    for (const [x, y] of corners) image.floodFill(MagickColors.Transparent, x, y);
  },
  make_transparent: (image, o) => {
    fuzzy(image, o);
    image.transparent(colour(o, "color"));
  },
  replace_color: (image, o) => {
    fuzzy(image, o);
    image.opaque(colour(o, "color"), colour(o, "to"));
  },
  flatten: (image, o) => {
    image.colorAlpha(colour(o, "color"));
    image.alpha(AlphaAction.Off);
  },
  opacity: (image, o) => {
    image.alpha(AlphaAction.Set);
    image.evaluate(Channels.Alpha, EvaluateOperator.Multiply, need(o, "opacity"));
  },
  composite: (image, o, overlay) => {
    if (o.width) overlay!.resize(new MagickGeometry(part(o.width, image.width), 0));
    image.composite(
      overlay!,
      CompositeOperator.Over,
      new Point(Math.round((o.left ?? 0) * image.width), Math.round((o.top ?? 0) * image.height)),
    );
  },
} satisfies Record<string, Apply>;

/** The operations and their fields, for tool descriptions. */
export const OPERATIONS_HELP =
  "Operations and their fields: crop (left, top, width, height as fractions); " +
  `resize (width and/or height in pixels up to ${MAX_EDIT_SIDE}, keeping shape unless stretch); rotate (degrees); ` +
  "flip_horizontal; flip_vertical; trim; blur and sharpen (sigma, radius); brightness_contrast (brightness, " +
  "contrast, -100 to 100); modulate (brightness, saturation, hue in percent, 100 unchanged); grayscale; negate; " +
  "posterize (levels); remove_background (fuzz percent: clears what connects to the corners); make_transparent " +
  "(color, fuzz); replace_color (color, to, fuzz); flatten (color behind transparency); opacity (0 to 1); " +
  "composite (path of an image laid on top; left, top, width as fractions).";

let ready: Promise<void> | undefined;

async function withImage<T>(path: string, use: (image: IMagickImage) => T): Promise<T> {
  const bytes = await Bun.file(path).bytes();
  // TGA has no signature for ImageMagick to know it by.
  const settings = new MagickReadSettings(/\.tga$/i.test(path) ? { format: MagickFormat.Tga } : {});
  return ImageMagick.read(bytes, settings, use);
}

/** Apply the operations in order and return a PNG. `file` gives the real path of an overlay. */
export async function editImage(
  path: string,
  operations: Operation[],
  file: (path: string) => string,
): Promise<Uint8Array> {
  await (ready ??= Bun.file(magickWasm as unknown as string)
    .bytes()
    .then(initializeImageMagick));
  // ImageMagick frees an image when its callback returns, so overlays are read before, as PNG bytes.
  const overlays = await Promise.all(
    operations.map(async (o) =>
      o.op === "composite"
        ? withImage(file(need(o, "path")), (image) => image.write(MagickFormat.Png, (d) => d.slice()))
        : undefined,
    ),
  );
  return withImage(path, (image) => {
    for (const [i, o] of operations.entries()) {
      const apply: Apply = OPERATIONS[o.op];
      const overlay = overlays[i];
      if (overlay) ImageMagick.read(overlay, (top) => apply(image, o, top));
      else apply(image, o);
      if (Math.max(image.width, image.height) > MAX_EDIT_SIDE) throw new Error(`sides are at most ${MAX_EDIT_SIDE}`);
    }
    return image.write(MagickFormat.Png, (data) => data.slice());
  });
}
