/**
 * Builds the working tree on a staging Docker host, copies the car data there and restarts its Compose service.
 *
 * The host's Compose file must run the service from the image `irpaint:staging-latest` and mount a folder at `/data`.
 * `dist/cars.irpack` and, if present, `captures/cars-full.irpack` are copied into it when they differ.
 *
 * Required environment variables:
 *   IRPAINT_STAGING_DOCKER_CONTEXT   Docker context for the staging host, with an ssh:// endpoint
 *   IRPAINT_STAGING_URL              Address of the staging server
 */
import { $ } from "bun";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const SERVICE = "irpaint";
const IMAGE = "irpaint";
const LATEST_TAG = `${IMAGE}:staging-latest`;
const IMAGE_RETAIN = 3;
const HEALTH_TIMEOUT_SECONDS = 60;

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is not set.`);
  return value;
}

const context = requireEnv("IRPAINT_STAGING_DOCKER_CONTEXT");
const url = requireEnv("IRPAINT_STAGING_URL").replace(/\/$/, "");
const docker = (...args: string[]) => $`docker --context ${context} ${args}`;
const root = join(import.meta.dir, "..");

const data = join(root, "dist/cars.irpack");
const detailed = join(root, "captures/cars-full.irpack");
const packs = existsSync(detailed) ? [data, detailed] : [data];
for (const pack of packs)
  if ((await Bun.file(pack).slice(0, 7).text()) === "version")
    throw new Error(`${pack} is a Git LFS pointer; run git lfs pull.`);

const tag = `${IMAGE}:staging-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;

const endpoint = (await $`docker context inspect --format ${"{{.Endpoints.docker.Host}}"} ${context}`.text()).trim();
if (!endpoint.startsWith("ssh://")) throw new Error(`Docker context ${context} does not use an ssh:// endpoint.`);
const sshHost = new URL(endpoint).host;

const names = (await docker("ps", "-a", "--filter", `label=com.docker.compose.service=${SERVICE}`, "-q").text())
  .split("\n")
  .filter(Boolean);
if (names.length !== 1)
  throw new Error(`Expected one Compose container for service "${SERVICE}", found ${names.length}.`);
const labels: Record<string, string> = await docker("inspect", "--format", "{{json .Config.Labels}}", names[0]!).json();
const project = labels["com.docker.compose.project"];
const workingDir = labels["com.docker.compose.project.working_dir"];
if (!project || !workingDir) throw new Error("The container has no Compose project labels.");

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const compose = (args: string) =>
  $`ssh ${sshHost} ${`cd ${quote(workingDir)} && docker compose -p ${quote(project)} ${args}`}`;

// Recreating would silently restart another image if the Compose file does not name the one built here.
const image = (await compose(`config --images ${SERVICE}`).text()).trim();
if (image !== LATEST_TAG)
  throw new Error(`The service uses ${image}; set "image: ${LATEST_TAG}" in ${workingDir} first.`);

const config: { services: Record<string, { volumes?: { type: string; source: string; target: string }[] }> } =
  await compose("config --format json").json();
const dataDir = config.services[SERVICE]?.volumes?.find((v) => v.type === "bind" && v.target === "/data")?.source;
if (!dataDir) throw new Error(`The service has no folder mounted at /data in ${workingDir}.`);

console.log(`\nBuilding ${tag} on ${context}`);
await docker("build", "--platform", "linux/amd64", "-t", tag, "-t", LATEST_TAG, root);

console.log(`\nCopying changed car data to ${sshHost}:${dataDir}`);
for (const pack of packs) {
  // 65532 is the image's user. rsync replaces the file in one step, so the running server never reads half of it.
  const copied =
    await $`rsync --checksum --chown=65532:65532 --chmod=F644 --out-format=%n ${pack} ${`${sshHost}:${dataDir}/`}`.text();
  console.log(`  ${basename(pack)}: ${copied.trim() ? "copied" : "unchanged"}`);
}

console.log("\nRecreating the service");
const deployed = Date.now();
await compose(`up -d --force-recreate ${SERVICE}`);

console.log(`\nWaiting for ${url}/api/health`);
let healthy = false;
for (let second = 0; second < HEALTH_TIMEOUT_SECONDS && !healthy; second++) {
  await Bun.sleep(1000);
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(5000) });
    // An older start time means the previous server is still answering.
    const health: { started?: string } = await response.json();
    healthy = response.ok && Date.parse(health.started ?? "") >= deployed;
  } catch {
    // Still starting.
  }
}
if (!healthy) {
  console.error(`For its logs: docker --context ${context} compose -p ${project} logs`);
  throw new Error(`No healthy new server after ${HEALTH_TIMEOUT_SECONDS}s.`);
}

const tags = (await docker("images", IMAGE, "--format", "{{.Tag}}").text())
  .split("\n")
  .filter((name) => /^staging-\d+$/.test(name))
  .sort()
  .reverse();
for (const old of tags.slice(IMAGE_RETAIN)) await docker("rmi", `${IMAGE}:${old}`).nothrow();

console.log(`\nDeployed ${tag} to ${url}`);
