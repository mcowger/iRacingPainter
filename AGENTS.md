# Agent notes

irpaint previews iRacing car paints on a 3D car without running iRacing. It is one Bun program: a command
line, a web server and, in the web page, **AI Assisted Creation**, where an agent designs paints. See
`README.md` for what users see and `docs/ai-assisted-creation.md` for the AI design.

## Layout

| Path | What |
|---|---|
| `viewer/src/core` | data file, rendering, image formats, view presets; shared by the CLI, server and page |
| `viewer/src/cli` | command line |
| `viewer/src/web` | server (`server.ts`) and page (`app.ts`, `cameras.ts`, `gl.ts`, `ai*.ts`) |
| `viewer/src/ai` | agent sessions, tools, system prompt, projects, model settings; `api.ts` is the server/page contract |
| `viewer/src/livery` | paint engine for `design.ts`, and `SKILL.md`, the agent's design guide |
| `viewer/src/capture` | `irpaint-capture.exe`, which captures a car on the iRacing PC and processes it with `mesh` and `bake`; `viewer/src/bake/uv.ts` decodes its stripe paints, so change those together |
| `viewer/src/mesh` | builds a car mesh from a capture, in stages (`read`, `poses`, `surface`, `outlines`, `shell`); the units a stage repeats run in Bun Workers, so keep them independent |
|`viewer/src/bake`|stages car data from captures and their meshes, in stages that run in Bun Workers|
|`viewer/src/spec-fit`|fits `src/core/spec-model.json` to `--spec` captures; must agree with `src/core/spec.ts`|
|`viewer/test`|`bun test`|
|`capture_tools`|the list of cars, and scripts for worktrees and publishing car data|
| `dist/cars.irpack` | car data, in Git LFS |

## Setup and commands

Use Bun 1.5 for everything; do not add Node, `tsc` or other test, lint or format tools.

`mise install && git lfs pull`, then in `viewer/`:

| Command | What |
|---|---|
| `bun install --frozen-lockfile` | dependencies |
| `bun run typecheck` | types (`bun check`) |
| `bun run lint <files>` | lint and fix (`bun lint --fix`); without files, everything |
| `bun run format <files>` | format in place (`bun fmt`, 120 columns from `bunfig.toml`) |
| `bun test` | tests; those needing `dist/cars.irpack` are skipped without it |
|`bun run mesh <captures> --output <dir>`|builds a car mesh from a capture (`--workers <n>`)|
|`bun run import <zip>...`|adds a contributed zip: a processed one to the data files, a full one to `captures/` with its mesh|
|`bun run bake` / `bake:full`|stages car data from `captures/` (a clone of the private captures repository)|
|`bun run spec-fit <shots> <capture>`|fits the spec map model (`--validate` writes nothing)|
| `bun run compile` | builds `dist/irpaint` |
| `bun run compile:capture` | builds `dist/irpaint-capture.exe` (Windows x64) |
|`bun run dev`|server with `--watch`|
|`bun run deploy:staging`|builds the working tree on the staging Docker host, copies changed car data there and restarts it (see `deploy-staging.ts`)|
| `./release.sh <tag>` | release archives for all four platforms, into `dist/release` |

After a change, run `typecheck`, `lint` and the tests that cover it, then `compile`: a bad import of a package can
pass the type check and still fail to bundle. `src/core/render.ts` and `src/web/gl.ts` implement the same rendering steps; change them together.

Do not build with `bun build --aot` (decided 2026-12, Bun 1.5.0, experimental): not worth it. It cut `irpaint`
startup from 133 ms to 5 ms but renders only about 10%, made `mesh` about 7% slower, and needs source and
`colmap-wasm` patch changes for worker paths and the `builtAt` macro.

Let `bun fmt` and `bun lint --fix` make their own fixes: run `lint` and `format` rather than editing by hand, and
fix only what they report and cannot fix. Formatting does not require retesting anything. `.prettierignore` leaves out the generated `src/core/spec-model.json`.

A lefthook pre-commit hook (`lefthook.yml`) fixes and re-stages the staged files of `viewer/`, and fails on any
remaining lint warning or type error. `bun install` adds it, except when `CI` is set; then use
`env -u CI bun install` in a fresh clone. Do not bypass it.

Pushing a `v*` tag publishes a release and a Docker image. Each `capture-v*` tag publishes only
`irpaint-capture.exe` in its own release. Never replace an existing asset or mark a capture release as "latest".
Match the latest application release when tagging capture (`v0.16.0` → `capture-v0.16.0`). If that capture
version is already taken, bump the patch within the same major and minor. Never reuse a published tag.

## Product rules

- AI mode and project management are web only. The command line gets no AI features.
- There is no login, and security is the user's responsibility. Do not add Host allowlists or similar blocks.
- The agent has no shell. Do not give it one.
- Build the page as asked. No extra buttons or controls; follow a sketch exactly.
- Prefer an established library to maintaining our own code.
- The program must work as a single compiled binary on Linux, macOS and Windows: no Python, no native
  add-ons, and WebAssembly or assets embedded with `with { type: "file" }`.

## The design agent

- Tools are in `src/ai/tools.ts`; pi's own are listed in `PI_TOOLS` in `src/ai/prompt.ts`. The system prompt
  lists both from those, and tells the model to call nothing else.
- When adding or removing a tool, also update the table in `src/livery/SKILL.md`, the README and tests.
- Tools that return pictures are `exposure: "model-only"`; data tools can also be called from codemode scripts.
- `versions/`, `session/` and `project.json` in a project are never changed by the agent's file tools.
- Every picture stays in the session and is resent with each request, so keep them small (`src/ai/images.ts`).

## Testing the agent

`test/ai.test.ts` runs AI mode against a fake OpenAI-compatible model and a fake engine. Extend it; tests
use no network.

The environment may hold real provider keys (`HF_TOKEN` and the like). In any trial run, use a new
`--ai-dir` and select the model explicitly, and never send data to a real model unless asked to.

## Checking the web server

Run your own server on an unused port. The Paseo preview runs `--watch`, so editing server code restarts it
and ends any agent run in it.

Before trusting a browser check, confirm the server answering is the one with your change:

```sh
curl -s http://127.0.0.1:<port>/api/health   # {"built", "started", "pid"}
```

- Compiled binary: `built` is when it was bundled, so it must be later than your last edit. `pid` must be
  the process you started; anything else is a leftover server on that port.
- `bun --watch`: `built` is when a file under `viewer/src` last changed. A page or style edit is served
  without a reload; a server edit also moves `started`. `pid` stays the same.

If the health reply looks right but the page does not, check that the served script contains the change.
