#!/usr/bin/env bun
/** irpaint: preview iRacing paints on captured cars. */
import { mkdirSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BACKGROUND_FILES } from "../core/background-files.ts";
import { BACKGROUNDS, findBackground } from "../core/background.ts";
import {
  detailedTarget,
  downloadData,
  downloadDetailed,
  downloadTarget,
  findDetailedPack,
  findPack,
} from "../core/data.ts";
import { decodeImage, encodeImage, OUTPUT_EXTENSIONS } from "../core/image.ts";
import { decodeSpec, specToMip } from "../core/mip.ts";
import { type Car, Pack } from "../core/pack.ts";
import { findView, presets } from "../core/presets.ts";
import { makeTexture, renderCamera, renderView, type Scene, type Texture } from "../core/render.ts";
import type { Rgb } from "../core/rgb.ts";
import { type Focus, MAX_ELEVATION, MAX_ZOOM, orbitCamera, zoomed } from "../core/scene.ts";
import type { SpecMap } from "../core/spec.ts";
import { bounds, contactSheet } from "./sheet.ts";

const HELP = `irpaint - preview iRacing paints on captured cars, without iRacing

Usage:
  irpaint --web [options]                 live 3D previews in the browser; "irpaint --web --help" for options
  irpaint --mcp [options]                 Streamable HTTP for external agents; add --web to serve both
  irpaint download                        get the car data file (cars.irpack) from GitHub
  irpaint download --detailed             get cars-full.irpack, with GitHub access to the captures
  irpaint cars                            list the cars in the data file
  irpaint views --car <car>               list golden-angle presets and captured views
  irpaint render <paint> [options]        render a paint (tga, png, jpg, webp, bmp, tiff, gif)
  irpaint spec2mip <spec.tga> [options]   make iRacing's .mip spec map from a 1024 or 2048 pixel TGA;
                                          written beside it, or to -o <file.mip>

Render options:
  -c, --car <car>        car id or name (default: the paint's folder name, if it is a car id)
  -v, --view <name>      golden angle: a preset or captured view; repeat for several
  -a, --azimuth <deg>    free angle around the car: 0 front, 90 its right side, 180 rear
  -e, --elevation <deg>  free angle above the horizon, 0 to ${MAX_ELEVATION} (default: 15)
  -z, --zoom <factor>    magnify the picture, 1 to ${MAX_ZOOM}, for details (not with --sheet)
  -f, --focus <x,y>      point of the unzoomed picture to zoom in on, as fractions from its top left
                         (default: 0.5,0.5; needs --zoom above 1)
  -s, --sheet            one contact sheet of several angles (default set, or your --view list)
  -b, --background <id>  put the car in a location: ${BACKGROUNDS.map((b) => b.id).join(", ")}
                         (default: Paint Shop's backdrop)
      --spec <spec.tga>  show the paint with this spec map (1024 or 2048 pixel TGA)
  -o, --output <file>    png, jpg or webp (default: preview.png)
  -w, --width <px>       output width (default: 1900; sheet: 1600)

Common options:
  -d, --detailed         require the captured pictures, which give the best quality. They are used by default for
                         cars in cars-full.irpack, if it is in your data folder, beside the program or in
                         captures/, or IRPAINT_DETAILED_DATA; "irpaint cars" says if it is there
      --no-detailed      use the regular data file even so
      --data <file>      use only this data file (default: IRPAINT_DATA, or cars.irpack in your data folder)
      --json             machine-readable output; errors are {"error": "..."} on stderr
  -h, --help

With neither --view nor --azimuth/--elevation, renders the "default" preset.
Golden angles place the paint most accurately; free angles are interpolated.
The car number, glass and tires come from the captures. A spec map's effect is an approximation.

Examples:
  irpaint render car_123.tga -c porsche963gtp --sheet -o sheet.png
  irpaint render livery.png -c p217 -v front-right -v rear-left-mid -o shot.png
  irpaint render livery.png -c 911 -a 30 -e 20 -o angle.jpg`;

const SHEET_VIEWS = ["front", "front-right-mid", "right", "rear-right-mid", "rear", "rear-left-mid", "left", "top"];
const MAX_WIDTH = 3800;

class UsageError extends Error {}

const parse = () => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        car: { type: "string", short: "c" },
        view: { type: "string", short: "v", multiple: true },
        azimuth: { type: "string", short: "a" },
        elevation: { type: "string", short: "e" },
        zoom: { type: "string", short: "z" },
        focus: { type: "string", short: "f" },
        sheet: { type: "boolean", short: "s" },
        background: { type: "string", short: "b" },
        spec: { type: "string" },
        output: { type: "string", short: "o" },
        width: { type: "string", short: "w" },
        data: { type: "string" },
        detailed: { type: "boolean", short: "d" },
        "no-detailed": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
};

type Options = ReturnType<typeof parse>["values"];

function number(value: string, name: string, min: number, max: number): number {
  const parsed = value.trim() === "" ? NaN : Number(value);
  if (!(parsed >= min && parsed <= max)) throw new UsageError(`--${name} must be a number from ${min} to ${max}`);
  return parsed;
}

const rounded = (value: number) => Math.round(value * 10) / 10;

function listCars(pack: Pack, options: Options) {
  const cars = pack.cars.map((c) => ({ id: c.info.id, name: c.info.name, views: c.info.views.length }));
  const detailed = findDetailedPack() !== undefined;
  if (options.json) return console.log(JSON.stringify({ cars, detailed }));
  for (const car of cars) console.log(`${car.id.padEnd(20)} ${car.name} (${car.views} views)`);
  console.log(`\ndetailed captures: ${detailed ? "installed, used by default" : "not installed"}`);
}

/** The same car from the detailed captures, if they are installed and have it, unless the options choose the data. */
function preferDetailed(car: Car, options: Options, warnings: string[]): Car {
  if (options.detailed || options["no-detailed"] || options.data) return car;
  try {
    const path = findDetailedPack();
    return (path && Pack.open(path).cars.find((c) => c.info.id === car.info.id)) || car;
  } catch (error) {
    warnings.push(`detailed captures are unavailable: ${(error as Error).message}`);
    return car;
  }
}

/** The data file, with the cars that only the detailed captures have unless the options choose the data. */
function openData(options: Options): Pack {
  const path = findPack(options.data);
  if (options["no-detailed"] || options.data) return Pack.open(path);
  try {
    return Pack.openWith(path, findDetailedPack());
  } catch {
    return Pack.open(path); // preferDetailed says why the detailed captures are unavailable
  }
}

function listViews(regular: Car, options: Options) {
  const warnings: string[] = [];
  const car = preferDetailed(regular, options, warnings);
  const describe = (v: { name: string; azimuth: number; elevation: number }) => ({
    view: v.name,
    azimuth: rounded(v.azimuth),
    elevation: rounded(v.elevation),
  });
  const named = presets(car.info).map((p) => ({ preset: p.name, ...describe(p.view) }));
  const views = car.info.views.map(describe);
  if (options.json) return console.log(JSON.stringify({ car: car.info.id, presets: named, views, warnings }));
  for (const warning of warnings) console.error(`warning: ${warning}`);
  console.log(`${car.info.name}\n\npresets:`);
  for (const p of named)
    console.log(`  ${p.preset.padEnd(18)} ${p.view.padEnd(10)} azimuth ${p.azimuth}  elevation ${p.elevation}`);
  console.log("\ncaptured views:");
  for (const v of views) console.log(`  ${v.view.padEnd(10)} azimuth ${v.azimuth}  elevation ${v.elevation}`);
}

interface Shot {
  label: string;
  view?: string; // captured view; absent for free angles
  azimuth: number;
  elevation: number;
  render: (width?: number) => Promise<Rgb>;
}

async function loadScene(id: string): Promise<Scene> {
  const background = findBackground(id);
  if (!background)
    throw new UsageError(`unknown background "${id}"; choose from: ${BACKGROUNDS.map((b) => b.id).join(", ")}`);
  return { background, image: await decodeImage(await Bun.file(BACKGROUND_FILES[background.id]).bytes()) };
}

function goldenShot(
  car: Car,
  paint: Texture,
  name: string,
  zoom: number,
  focus?: Focus,
  scene?: Scene,
  spec?: SpecMap,
): Shot {
  const view = findView(car.info, name);
  return {
    label: name.toLowerCase(),
    view: view.name,
    azimuth: rounded(view.azimuth),
    elevation: rounded(view.elevation),
    render: (target) =>
      renderView(car, view, paint, zoom, (target ?? car.info.width) / car.info.width, scene, spec, focus),
  };
}

async function render(pack: Pack, paintPath: string, options: Options) {
  const free = options.azimuth !== undefined || options.elevation !== undefined;
  if (free && (options.view || options.sheet))
    throw new UsageError("--azimuth/--elevation cannot be combined with --view or --sheet");
  if (options.zoom !== undefined && options.sheet) throw new UsageError("--zoom cannot be combined with --sheet");
  const zoom = options.zoom === undefined ? 1 : number(options.zoom, "zoom", 1, MAX_ZOOM);
  let focus: Focus | undefined;
  if (options.focus !== undefined) {
    if (zoom === 1) throw new UsageError("--focus needs --zoom above 1");
    const parts = options.focus.split(",");
    if (parts.length !== 2) throw new UsageError("--focus must be x,y");
    const [x, y] = parts.map((part) => number(part, "focus", 0, 1));
    focus = { x, y };
  }
  const output = options.output ?? "preview.png";
  const extension = extname(output).toLowerCase();
  if (!OUTPUT_EXTENSIONS.includes(extension))
    throw new UsageError(`--output must end in ${OUTPUT_EXTENSIONS.join(", ")}`);
  const width = options.width === undefined ? undefined : Math.round(number(options.width, "width", 64, MAX_WIDTH));

  const folder = basename(dirname(resolve(paintPath))).toLowerCase();
  const inferred = pack.cars.find((c) => c.info.id === folder);
  if (!options.car && !inferred)
    throw new UsageError(`--car is required; choose from: ${pack.cars.map((c) => c.info.id).join(", ")}`);
  const warnings: string[] = [];
  const car = preferDetailed(options.car ? pack.car(options.car) : inferred!, options, warnings);

  const file = Bun.file(paintPath);
  if (!(await file.exists())) throw new Error(`paint not found: ${paintPath}`);
  const image = await decodeImage(await file.bytes()).catch((error) => {
    throw new Error(`cannot read ${paintPath}: ${error.message}`);
  });
  if (image.width !== image.height) warnings.push(`paint is ${image.width}x${image.height}; iRacing paints are square`);
  const paint = makeTexture(image);
  const scene = options.background === undefined ? undefined : await loadScene(options.background);
  const spec = options.spec === undefined ? undefined : await loadSpec(options.spec);

  let shots: Shot[];
  if (free) {
    const azimuth = number(options.azimuth ?? "45", "azimuth", -3600, 3600);
    const elevation = number(options.elevation ?? "15", "elevation", 0, MAX_ELEVATION);
    shots = [
      {
        label: "free",
        azimuth,
        elevation,
        render: async (target) => {
          const { shell } = await car.geometry();
          const scale = (target ?? car.info.width) / car.info.width;
          const camera = zoomed(orbitCamera(car.info, azimuth, elevation, shell.position, scale), zoom, focus);
          return renderCamera(car, paint, camera, undefined, scene, spec);
        },
      },
    ];
  } else {
    const names = options.view ?? (options.sheet ? SHEET_VIEWS : ["default"]);
    shots = names.map((name) => goldenShot(car, paint, name, zoom, focus, scene, spec));
  }

  mkdirSync(dirname(resolve(output)), { recursive: true });
  const written: { output: string; view?: string; label: string; azimuth: number; elevation: number }[] = [];
  const describe = (shot: Shot) => ({
    label: shot.label,
    view: shot.view,
    azimuth: shot.azimuth,
    elevation: shot.elevation,
  });
  let tiles: object[] | undefined;
  if (options.sheet) {
    const images = [];
    for (const shot of shots)
      images.push({ image: await shot.render(), crop: bounds((await car.golden(shot.view!)).outline) });
    const sheet = await contactSheet(images, width ?? 1600);
    await Bun.write(output, await encodeImage(sheet.image, extension));
    tiles = shots.map((shot, i) => ({ ...describe(shot), ...sheet.cells[i] }));
    written.push({ output: resolve(output), label: "sheet", azimuth: shots[0].azimuth, elevation: shots[0].elevation });
  } else {
    for (const shot of shots) {
      const path = shots.length === 1 ? output : `${output.slice(0, -extension.length)}-${shot.label}${extension}`;
      // Free and zoomed pictures are rendered at the requested size; the other golden angles are resized.
      await Bun.write(path, await encodeImage(await shot.render(width), extension, width));
      written.push({ output: resolve(path), ...describe(shot) });
    }
  }

  if (options.json) {
    const result = tiles
      ? { car: car.info.id, output: written[0].output, tiles, warnings }
      : { car: car.info.id, images: written, warnings };
    console.log(JSON.stringify(result));
    return;
  }
  for (const warning of warnings) console.error(`warning: ${warning}`);
  if (tiles) {
    console.log(`wrote ${written[0].output}`);
    console.log("tiles, left to right then top to bottom:", shots.map((s) => `${s.label} (${s.view})`).join(", "));
  } else
    for (const image of written)
      console.log(
        `wrote ${image.output} (${image.view ?? "free"}, azimuth ${image.azimuth}, elevation ${image.elevation})`,
      );
}

async function loadSpec(path: string): Promise<SpecMap> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`spec map not found: ${path}`);
  return decodeSpec(await file.bytes()).catch((error) => {
    throw new Error(`cannot read ${path}: ${error.message}`);
  });
}

async function spec2mip(path: string, options: Options) {
  const output = options.output ?? path.slice(0, path.length - extname(path).length) + ".mip";
  if (extname(output).toLowerCase() !== ".mip") throw new UsageError("--output must end in .mip");
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`spec map not found: ${path}`);
  const mip = await specToMip(await file.bytes()).catch((error) => {
    throw new Error(`cannot convert ${path}: ${error.message}`);
  });
  mkdirSync(dirname(resolve(output)), { recursive: true });
  await Bun.write(output, mip);
  console.log(options.json ? JSON.stringify({ output: resolve(output) }) : `wrote ${resolve(output)}`);
}

async function download(options: Options) {
  const target = options.detailed ? detailedTarget() : downloadTarget(options.data);
  if (!options.json) console.log(`downloading the ${options.detailed ? "detailed captures" : "car data"}…`);
  await (options.detailed ? downloadDetailed(target) : downloadData(target));
  console.log(options.json ? JSON.stringify({ data: target }) : `wrote ${target}`);
}

async function main() {
  const { values, positionals } = parse();
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(HELP);
  if (!["download", "cars", "views", "render", "spec2mip"].includes(command))
    throw new UsageError(`unknown command "${command}"`);
  const takesFile = command === "render" || command === "spec2mip";
  if (rest.length !== (takesFile ? 1 : 0))
    throw new UsageError(takesFile ? `${command} takes one file` : `${command} takes no arguments`);
  if (command === "spec2mip") return spec2mip(rest[0], values);
  if (values.detailed && values.data) throw new UsageError("--detailed cannot be combined with --data");
  if (values.detailed && values["no-detailed"])
    throw new UsageError("--detailed cannot be combined with --no-detailed");
  if (command === "download") return download(values);
  const detailed = values.detailed ? findDetailedPack() : undefined;
  if (values.detailed && !detailed)
    throw new Error("detailed captures are not installed; leave out --detailed, or set IRPAINT_DETAILED_DATA");
  const pack = detailed ? Pack.open(detailed) : openData(values);
  if (command === "cars") return listCars(pack, values);
  if (command === "views") {
    if (!values.car) throw new UsageError("views needs --car <car>");
    return listViews(pack.car(values.car), values);
  }
  await render(pack, rest[0], values);
}

try {
  // A child process running a design; not a command.
  if (process.env.IRPAINT_DESIGN_WORKER) await (await import("../livery/worker.ts")).runWorker();
  // Importing the server parses its flags and starts listening, so CLI commands must not load it.
  else if (process.argv.includes("--web") || process.argv.includes("--mcp")) await import("../web/server.ts");
  else await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const usage = error instanceof UsageError;
  if (process.argv.includes("--json")) console.error(JSON.stringify({ error: message }));
  else console.error(`irpaint: ${message}${usage ? "\nrun `irpaint --help` for usage" : ""}`);
  process.exit(usage ? 2 : 1);
}
