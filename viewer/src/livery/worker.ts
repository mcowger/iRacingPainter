/**
 * Runs a design.ts in a child process, so that it can be stopped and cannot take the server down.
 * The child is this same program, told by WORKER_ENV (see cli/main.ts) to run a job file.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { measureCar } from "./geometry.ts";
import { createLib, type Layers } from "./lib.ts";
import { Template } from "./template.ts";
import type { Car, Design, Vec3 } from "./types.ts";

export const WORKER_ENV = "IRPAINT_DESIGN_WORKER";

const TIMEOUT = 180_000; // ms
const LOG_LIMIT = 20_000; // characters of the design's output that are kept, from the end

export type DesignCar = { id: string; pack: string; psd: string; cache: string } | { module: string }; // exports load(): {car, layers}, for tests

export interface DesignOutput {
  count: number;
  carbon: Vec3;
  colour: Float32Array; // count * 3
  metallic: Float32Array; // count
  rough: Float32Array; // count
  log: string;
}

interface Job {
  design: string;
  car: DesignCar;
}

type Outcome = { error: string } | { count: number; carbon: Vec3 };

const PARTS = ["colour", "metallic", "rough"] as const;

export async function runDesign(input: {
  design: string;
  car: DesignCar;
  signal?: AbortSignal;
  timeout?: number; // ms
}): Promise<DesignOutput> {
  const { signal, timeout = TIMEOUT } = input;
  signal?.throwIfAborted();
  const design = resolve(input.design);
  if (!(await Bun.file(design).exists())) throw new Error(`no design at ${design}`);
  const work = mkdtempSync(join(tmpdir(), "irpaint-design-"));
  try {
    const job = join(work, "job.json");
    await Bun.write(job, JSON.stringify({ design, car: input.car } satisfies Job));
    // A compiled binary is its own entry point; under bun it has to be told which script to run.
    const compiled = /\$bunfs|~BUN/.test(import.meta.dir);
    const main = compiled ? [] : [join(import.meta.dir, "../cli/main.ts")];
    const child = Bun.spawn([process.execPath, ...main], {
      cwd: dirname(design),
      env: { ...process.env, [WORKER_ENV]: job },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeout);
    signal?.addEventListener("abort", kill);

    let log = "";
    const readers = [child.stdout, child.stderr].map((stream) => stream.getReader());
    const drained = Promise.all(
      readers.map(async (reader) => {
        const decoder = new TextDecoder();
        for (let part = await reader.read(); !part.done; part = await reader.read())
          log = (log + decoder.decode(part.value, { stream: true })).slice(-LOG_LIMIT);
      }),
    );
    try {
      await child.exited;
      // Something the design started may still hold the pipes.
      await Promise.race([drained, Bun.sleep(500)]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      for (const reader of readers) reader.cancel();
    }
    signal?.throwIfAborted();
    const tail = log && `\n${log}`;
    if (timedOut) throw new Error(`the design did not finish within ${timeout / 1000} s${tail}`);

    const result = Bun.file(join(work, "result.json"));
    if (!(await result.exists()))
      throw new Error(`the design process ended without a result (exit ${child.signalCode ?? child.exitCode})${tail}`);
    const outcome = (await result.json()) as Outcome;
    if ("error" in outcome) throw new Error(`${outcome.error}${tail}`);
    const [colour, metallic, rough] = await Promise.all(
      PARTS.map(async (name) => new Float32Array(await Bun.file(join(work, name)).arrayBuffer())),
    );
    return { ...outcome, colour, metallic, rough, log };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function load(spec: DesignCar): Promise<{ car: Car; layers: Layers }> {
  if ("module" in spec) return (await import(spec.module)).load();
  const template = new Template(await Bun.file(spec.psd).bytes());
  const car = await measureCar({
    id: spec.id,
    pack: spec.pack,
    cache: spec.cache,
    paintable: template.paintable(),
    numberLayer: template.numberLayer(),
  });
  return { car, layers: { names: template.names, solid: (path) => template.solid(path) } };
}

/** `length` finite numbers, one value standing for all where `single` allows. */
function values(value: unknown, name: string, length: number, single: boolean): Float32Array {
  if (single && typeof value === "number") value = new Float32Array(length).fill(value);
  if (!Array.isArray(value) && !(ArrayBuffer.isView(value) && "length" in value))
    throw new Error(
      `${name} must be ${single ? "a number or " : ""}an array of ${length} numbers, not ${typeof value}`,
    );
  const array = value as ArrayLike<number>;
  if (array.length !== length) throw new Error(`${name} has ${array.length} values; it needs ${length}`);
  const out = Float32Array.from(array);
  const bad = out.findIndex((x) => !Number.isFinite(x));
  if (bad >= 0) throw new Error(`${name}[${bad}] is not a finite number`);
  return out;
}

/** An error with the places in the design's folder that led to it. */
function explain(error: unknown, folder: string): string {
  if (error instanceof AggregateError) return error.errors.map((e) => explain(e, folder)).join("\n");
  const { name, message, stack, position } = error as Error & {
    position?: { file: string; line: number; column: number; lineText: string } | null;
  };
  if (position) return `${position.file}:${position.line}:${position.column}: ${message}\n${position.lineText}`;
  if (!stack) return String(error);
  const places = stack.split("\n").filter((line) => line.includes(folder));
  return [`${name}: ${message}`, ...places].join("\n");
}

export async function runWorker(): Promise<never> {
  const path = process.env[WORKER_ENV]!;
  delete process.env[WORKER_ENV]; // whatever the design starts is not a worker
  const work = dirname(path);
  const { design, car: spec } = (await Bun.file(path).json()) as Job;
  let outcome: Outcome;
  try {
    const { car, layers } = await load(spec);
    const module = (await import(design)) as Partial<Design>;
    if (typeof module.default !== "function") throw new Error("design.ts must export default function (car, lib)");
    const carbon = values(module.CARBON, "CARBON", 3, false);
    const paint = await module.default(car, createLib(dirname(design), layers));
    if (!paint) throw new Error("the design returned nothing; it must return {colour, metallic, rough}");
    const out = {
      colour: values(paint.colour, "colour", car.count * 3, false),
      metallic: values(paint.metallic, "metallic", car.count, true),
      rough: values(paint.rough, "rough", car.count, true),
    };
    for (const name of PARTS) await Bun.write(join(work, name), out[name]);
    outcome = { count: car.count, carbon: [carbon[0], carbon[1], carbon[2]] };
  } catch (error) {
    outcome = { error: explain(error, dirname(design)) };
  }
  await Bun.write(join(work, "result.json"), JSON.stringify(outcome));
  process.exit(0);
}
