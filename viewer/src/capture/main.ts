// irpaint-capture.exe: capture one of your cars on this Windows PC and zip it up to send to the
// project.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { workerUrl as bakeWorker } from "../bake/pool";
import { workerUrl as meshWorker } from "../mesh/pool";
import { type Car, nameKey, resolveCar, searchCars } from "./cars";
import { findCustomer } from "./customer";
import { decodePng } from "./image";
import { Interrupted, sleep, watchForStop } from "./interrupt";
import { readLine } from "./ocr";
import { captureOrbits, packageCapture } from "./orbits";
import {
  CarNotFound,
  closePaintShop,
  customDecalsOn,
  paintShopIsOpen,
  reopenPaintShop,
  saveScreen,
  selectCar,
} from "./paint-shop";
import { loadLibnut, Pc } from "./pc";
import { processCapture } from "./process";
import selfTestText from "./self-test.png" with { type: "file" };
import { captureSpecs } from "./spec";
import { Windows } from "./win32";

declare const IRPAINT_CAPTURE_VERSION: string | undefined;

const VERSION = typeof IRPAINT_CAPTURE_VERSION === "string" ? IRPAINT_CAPTURE_VERSION : "source";
const MAX_MATCHES = 15;

const USAGE = `irpaint-capture [options]
  --car <name>       car display name or paint folder; default: ask
  --customer <id>    your iRacing customer ID; default: found on this PC, or ask
  --output <folder>  default: Documents\\irpaint-captures\\<car>
  --reference <tga>  also capture this livery, to compare previews with
  --check            only check that capturing would work
  --yes              do not wait for Enter before starting
  --spec             capture under test spec maps instead, to calibrate the viewer; use a car
                     you have no spec map for. Default folder: <car>-spec
  --self-test        check the program itself and exit`;

function ask(question: string): string {
  const answer = prompt(question);
  if (answer === null) throw new Interrupted();
  return answer.trim();
}

/** The ID found on this PC, unless the user types another; asks outright when there is none. */
async function chooseCustomer(documents: string, yes: boolean): Promise<string> {
  const found = await findCustomer(process.env.APPDATA ?? "", documents);
  if (!found) return ask("Your iRacing customer ID (a number, on your account page):");
  if (yes) return found;
  // Not ask: a bare Enter, which prompt returns as null, accepts the ID.
  return prompt(`Your iRacing customer ID is ${found} (press Enter to accept, or type another):`)?.trim() || found;
}

/** Ask for part of a car's name until exactly one car is picked. */
function chooseCar(): Car {
  let matches: Car[] = [];
  for (;;) {
    const answer = ask("Car (part of its name, such as mustang gt3):");
    const picked = /^\d+$/.test(answer) ? matches[Number(answer) - 1] : undefined;
    if (picked) return picked;
    matches = searchCars(answer);
    if (!matches.length) {
      console.log("no car matches; try fewer or other words");
    } else if (matches.length > MAX_MATCHES) {
      console.log(`${matches.length} cars match; type more of the name`);
      matches = [];
    } else {
      for (const [index, car] of matches.entries()) {
        console.log(`${String(index + 1).padStart(4)}  ${car.name}`);
      }
      console.log("Type the number of your car, or search again.");
    }
  }
}

/** Give the user time to let go before the program moves the mouse and types. */
async function warnTakeover(): Promise<void> {
  console.log("\nThe program is about to take over your mouse and keyboard. Do not touch them.");
  for (let seconds = 3; seconds > 0; seconds--) {
    process.stdout.write(`${seconds}... `);
    await sleep(1);
  }
  console.log();
}

/** Select the car and check the layout, before any paint file is touched. */
async function preflight(pc: Pc, car: Car, check: string): Promise<void> {
  await reopenPaintShop(pc);
  if (!(await paintShopIsOpen(pc))) {
    await saveScreen(pc, check);
    throw new Error(
      `Paint Shop did not open as expected; see ${check}. ` +
        "The iRacing UI must be on its main page, at its normal zoom",
    );
  }
  try {
    await selectCar(pc, car.name);
  } catch (error) {
    if (error instanceof CarNotFound) {
      throw new CarNotFound(`You do not own the ${car.name}: Paint Shop does not list it.`, {
        cause: error,
      });
    }
    if (error instanceof Interrupted) throw error;
    await saveScreen(pc, check);
    throw new Error(`${(error as Error).message}; see ${check}`, { cause: error });
  }
  if (customDecalsOn(pc)) {
    throw new Error("turn off Show Custom Decals in Paint Shop, then run again");
  }
  await saveScreen(pc, check);
  console.log(`checks passed; ${check} shows what will be captured`);
}

/** The first reply of a new worker to a message it cannot act on, which shows that it loads. */
async function reply(url: URL | string, message: unknown): Promise<{ text?: string }> {
  const worker = new Worker(url, { type: "module" });
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = (event: MessageEvent) => resolve(event.data);
      worker.onerror = (event: ErrorEvent) => reject(new Error(event.message));
      worker.postMessage(message);
    });
  } finally {
    worker.terminate();
  }
}

/** Processing a capture runs in workers, which a compiled program has to find. */
async function checkWorkers(): Promise<void> {
  await reply(meshWorker.href, { id: 0, job: { kind: "self-test" } });
  await reply(bakeWorker.href, { id: 0, type: "self-test" });
  const colmap = Bun.isStandaloneExecutable
    ? new URL("./node_modules/colmap-wasm/dist/worker.js", import.meta.url)
    : new URL("./worker.js", import.meta.resolve("colmap-wasm"));
  // It answers only once its WebAssembly has loaded, or has failed to.
  const { text } = await reply(colmap.href, { kind: "self-test" });
  if (text?.includes("Aborted")) throw new Error(`COLMAP did not load: ${text}`);
}

/** Check that what is built in works, without needing iRacing. */
async function selfTest(): Promise<void> {
  const text = await readLine(decodePng(await Bun.file(selfTestText).bytes()));
  if (nameKey(text) !== "paintshop") throw new Error(`OCR read "${text}"`);
  loadLibnut();
  new Windows().screenSize();
  resolveCar("Ford Mustang GT3");
  await checkWorkers();
  console.log(`self-test passed (${VERSION})`);
}

interface Options {
  car?: string;
  customer?: string;
  output?: string;
  reference?: string;
  check: boolean;
  spec: boolean;
  yes: boolean;
  "self-test": boolean;
  help: boolean;
}

function options(): Options {
  return parseArgs({
    options: {
      car: { type: "string" },
      customer: { type: "string" },
      output: { type: "string" },
      reference: { type: "string" },
      check: { type: "boolean", default: false },
      spec: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      "self-test": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  }).values;
}

async function run(args: Options): Promise<void> {
  console.log(
    "iRacing car capture\n\nStart the iRacing UI and leave it on its main page. " +
      "Its window will be moved and resized.\n",
  );
  const system = new Windows();
  const customer = args.customer ?? (await chooseCustomer(system.documents(), args.yes));
  if (!/^\d+$/.test(customer)) throw new Error("the customer ID is a number");
  const base = join(system.documents(), "irpaint-captures");
  await mkdir(base, { recursive: true });

  if (args.reference && !(await Bun.file(args.reference).exists())) {
    throw new Error(`${args.reference} does not exist`);
  }
  const requested = args.car ? resolveCar(args.car) : undefined;
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.on(signal, stop);
  }
  watchForStop(() => stopping || system.stopKeyDown());

  let car: Car;
  for (;;) {
    car = requested ?? chooseCar();
    await warnTakeover();
    const pc = await Pc.connect(system);
    try {
      await preflight(pc, car, join(base, "check.png"));
      break;
    } catch (error) {
      if (!(error instanceof CarNotFound) || requested) throw error;
      console.log(`\n${error.message}\nStarting over; click this window.`);
    } finally {
      await closePaintShop(pc, false);
    }
  }
  if (args.check) return;

  const output = args.output ?? join(base, args.spec ? `${car.paintDir}-spec` : car.paintDir);
  console.log(
    `\nCapturing the ${car.name} takes up to ${args.spec ? "an hour" : "half an hour"}. Do not use the mouse or ` +
      "keyboard until it finishes.\nTo stop, press Ctrl+Alt+Q; run again to continue.",
  );
  // Not ask: Bun's prompt returns null for a bare Enter.
  if (!args.yes) prompt("Press Enter to start...");
  await warnTakeover();
  const capture = {
    connect: () => Pc.connect(system),
    car,
    customer,
    paintRoot: join(system.documents(), "iRacing", "paint"),
    output,
  };
  if (args.spec) {
    await captureSpecs(capture);
    console.log(`\nDone. The shots are in ${output}\n`);
    return;
  }
  await captureOrbits({ ...capture, reference: args.reference });
  const archive = await packageCapture(output, car.paintDir, system.desktop(), VERSION);
  console.log("\nThe capture is done, and the mouse and keyboard are yours again. Processing it takes a few minutes.");
  let processed: string;
  try {
    processed = await processCapture(output, car.paintDir, system.desktop(), VERSION);
  } catch (error) {
    console.log(`\nProcessing failed: ${(error as Error).message}\n\nPlease upload this file:\n\n  ${archive}\n`);
    return;
  }
  console.log(
    `\nDone. Please upload this file:\n\n  ${processed}\n\nKeep this one too: we may ask for it.\n\n  ${archive}\n`,
  );
}

async function main(): Promise<number> {
  // A double-clicked console would close before anything can be read.
  const interactive = process.argv.length === 2;
  let status = 0;
  try {
    const args = options();
    if (args.help) {
      console.log(USAGE);
    } else if (args["self-test"]) {
      await selfTest();
    } else if (process.platform !== "win32") {
      throw new Error("this runs on the Windows PC with iRacing");
    } else {
      await run(args);
    }
  } catch (error) {
    if (error instanceof Interrupted) {
      console.log("\nstopped; run again to continue");
      status = 130;
    } else {
      console.log((error as Error).message);
      status = 1;
    }
  }
  if (interactive) prompt("Press Enter to close...");
  return status;
}

process.exit(await main());
