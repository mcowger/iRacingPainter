#!/usr/bin/env bun
/**
 * Fit the viewer's spec map shading to the shots of irpaint-capture --spec.
 * Stages: load, register, features, train, report and write.
 */
import { fileURLToPath } from "node:url";

import { extractAllViews, type PairData } from "./features.ts";
import { HELD_SPECS, HELD_VIEW, loadDataset } from "./load.ts";
import { errorReport, writeModel } from "./model.ts";
import { registerViews } from "./register.ts";
import { train } from "./train.ts";

const DEFAULT_MODEL = fileURLToPath(new URL("../core/spec-model.json", import.meta.url));

const USAGE = `Fit the viewer's spec map shading to the shots of irpaint-capture --spec.

usage: spec-fit [-h] [--validate] [--output OUTPUT] shots capture

positional arguments:
  shots              output of irpaint-capture --spec
  capture            irpaint-capture capture of the same car, with its mesh

options:
  -h, --help         show this help message and exit
  --validate         hold a view and some spec maps out, report the error and write nothing
  --output OUTPUT    where to write the model (default: viewer/src/core/spec-model.json)`;

interface Arguments {
  shots: string;
  capture: string;
  validate: boolean;
  output: string;
}

function parseArguments(argv: string[]): Arguments | number {
  const positional: string[] = [];
  let validate = false;
  let output = DEFAULT_MODEL;
  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i]!;
    if (argument === "-h" || argument === "--help") {
      console.log(USAGE);
      return 0;
    } else if (argument === "--validate") validate = true;
    else if (argument === "--output") {
      const value = argv[++i];
      if (!value) throw new Error("--output needs a path");
      output = value;
    } else if (argument.startsWith("-")) throw new Error(`unknown option ${argument}`);
    else positional.push(argument);
  }
  if (positional.length !== 2) throw new Error("expected shots and capture paths");
  return { shots: positional[0]!, capture: positional[1]!, validate, output };
}

interface LabelledPair {
  view: string;
  spec: string;
  pair: PairData;
}

async function main(): Promise<number> {
  let args: Arguments | number;
  try {
    args = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (typeof args === "number") return args;

  // 1. Load the capture mesh and the shot layout.
  const dataset = await loadDataset(args.shots, args.capture);
  // 2. Register each capture view onto its shots.
  const matrices = await registerViews(dataset.views);
  // 3. Sample each shot's paint pixels into network inputs and targets.
  const views = await extractAllViews(dataset, matrices, 0);
  const all: LabelledPair[] = [];
  for (const { view, pairs } of views) {
    console.log(`loaded ${view}: ${pairs.length} spec maps`);
    for (const pair of pairs) all.push({ view, spec: pair.spec.join("_"), pair });
  }
  // 4. Train on every pair except what validation holds out.
  const held = (entry: LabelledPair) => args.validate && (entry.view === HELD_VIEW || HELD_SPECS.has(entry.spec));
  const used = all.filter((entry) => !held(entry));
  const model = await train(used.map((entry) => entry.pair));
  // 5. Report.
  const report = (label: string, entries: LabelledPair[]) => {
    const result = errorReport(
      model,
      entries.map((entry) => entry.pair),
    );
    if (result)
      console.log(`${label}: ${result.fitted.toFixed(2)} levels (ignoring the spec map: ${result.ignored.toFixed(2)})`);
  };
  report("fitted shots", used);
  if (args.validate) {
    report(
      "held-out view",
      all.filter((entry) => entry.view === HELD_VIEW && !HELD_SPECS.has(entry.spec)),
    );
    report(
      "held-out spec maps",
      all.filter((entry) => HELD_SPECS.has(entry.spec) && entry.view !== HELD_VIEW),
    );
    return 0;
  }
  // 6. Write.
  await writeModel(model, args.output);
  console.log(`wrote ${args.output}`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
