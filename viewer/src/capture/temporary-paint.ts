import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";

const REPLACE_ATTEMPTS = 20;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function digest(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

type Target = { root: string; paintDir: string; customer: string };
type Install = (source: string) => Promise<void>;

export async function withCapturePaint(
  target: Target,
  paint: string,
  spec: string,
  use: (installPaint: Install, installSpec: Install) => Promise<void>,
): Promise<void> {
  const base = `car_spec_${target.customer}`;
  // iRacing can regenerate the MIP while the owner's spec TGA is present.
  await withTemporaryPaint({ ...target, file: `${base}.tga` }, undefined, async () => {
    await withTemporaryPaint({ ...target, file: `${base}.mip` }, spec, async (installSpec) => {
      await withTemporaryPaint(target, paint, (installPaint) => use(installPaint, installSpec));
    });
  });
}

/** Set the original aside as .bak, optionally installing a replacement. */
export async function withTemporaryPaint(
  { root, paintDir, customer, file = `car_${customer}.tga` }: Target & { file?: string },
  paint: string | undefined,
  use: (install: Install) => Promise<void>,
): Promise<void> {
  if (!(await exists(root))) {
    throw new Error(`${root} does not exist; is iRacing installed for this Windows user?`);
  }
  const directory = join(root, paintDir);
  const target = join(directory, file);
  const backup = `${target}.bak`;
  const staged = join(directory, `.${basename(target)}.irpaint`);
  if (await exists(backup)) {
    throw new Error(
      `refusing: ${backup} already exists, probably from an interrupted run. It is your own ` +
        `paint: delete ${basename(target)} beside it, rename it to ${basename(target)}, ` +
        "then run again",
    );
  }
  const original = (await exists(target)) ? await digest(target) : undefined;
  const createdDirectory = !(await exists(directory));
  const installed = new Set<string>();

  const install = async (source: string) => {
    installed.add(await digest(source));
    await copyFile(source, staged);
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(staged, target);
        return;
      } catch (error) {
        // iRacing may be reading the current paint.
        const busy = ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code!);
        if (!busy || attempt === REPLACE_ATTEMPTS) throw error;
        await Bun.sleep(250);
      }
    }
  };

  const restore = async () => {
    await rm(staged, { force: true });
    if ((await exists(target)) && installed.has(await digest(target))) await rm(target);
    if (original) {
      // rename would replace a paint someone else saved meanwhile.
      if ((await exists(backup)) && !(await exists(target))) await rename(backup, target);
      if (!(await exists(target)) || (await digest(target)) !== original) {
        throw new Error(`${target} does not match your original paint; check ${backup}`);
      }
      console.log("original paint restored and verified");
    } else if (createdDirectory && !(await readdir(directory)).length) {
      await rmdir(directory);
    }
  };

  try {
    await mkdir(directory, { recursive: true });
    if (original) {
      await rename(target, backup);
      console.log(`existing paint renamed to ${backup}`);
    }
    if (paint !== undefined) await install(paint);
    await use(install);
  } finally {
    await restore();
  }
}
