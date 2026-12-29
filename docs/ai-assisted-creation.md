# AI Assisted Creation

Status: built, and tried with DeepSeek 4.1 Flash. December 2026.

This adds a mode to the irpaint web page where you chat with an agent that designs a paint, and watch the result on the 3D car as it works. You can upload concept art, turn the car while the agent runs, ask for changes, and download the finished files.

v1 is done when someone can go from concept art to a finished paint without opening a terminal or an image editor.

AI mode and project management are web only. The CLI stays in the same program and behaves exactly as it does today, with no AI or file management commands.

## Not in v1

- Manual painting or colouring
- AI image generation
- Trading Paints upload
- Saving straight into the iRacing paint folder
- Copying a design to another car
- Phone layout
- User-supplied PSD templates. We never accept these.

## Decisions

| Topic | Decision |
|---|---|
| Audience | Any irpaint user, running it locally or in Docker |
| Agent | `@earendil-works/pi-coding-agent` SDK, inside the irpaint binary |
| Engine | TypeScript. No Python for users. |
| Agent access | Files and livery tools, no shell. Anyone who wants isolation runs it in Docker. |
| Models | Users sign in with Claude, ChatGPT or Codex, or supply an API key. The model must accept images. An image model is optional; with one set, the agent can generate and edit artwork. |
| Login to irpaint | None |
| Project | One paint for one car |
| Docker | One image, on a slim Debian base |

### Why the pi SDK

We don't want to maintain an agent. The SDK already has sessions, skills, model keys, tool calls, steering and abort. We write the chat panel and the livery tools.

I tested it in a Bun-compiled Linux binary against a fake local model. A custom tool call, streaming, abort and a saved session all worked. It adds about 13 MB to the binary. Not yet tested on Windows or macOS.

Pi Roam was the other candidate. It doesn't run on Bun 1.5.0 (it imports `findPackageJSON` from `node:module`, which Bun doesn't have). It does run on Node 26.15.1, but its page sends `X-Frame-Options: DENY`, so we can't put it in a frame, and it installs 363 MB of packages.

### Why TypeScript for the engine

The current livery scripts need numpy, scipy, Pillow and psd-tools, a 187 MB environment on Linux. A port keeps irpaint a single program.

What the spike showed:

- **Position map.** Identical to Python for the 992, 963 and F3, given the same symmetry fit. Drawing it takes about 0.15 s.
- **PSD templates.** `ag-psd` read all 11. Checksums matched for 89 of 97 layers. The other 8 differ only in the colour of the Wire guide, and the engine reads only its alpha.
- **Designs.** A compiled binary can import a `design.ts` written after it was built, or run it in a child process with `BUN_BE_BUN=1`.

Symmetry, hole and arch fitting use scipy's KD-tree, Nelder-Mead, distance transform and least squares, so they were the main risk of the port.

## How it works

### Page

The layout follows the mockup, with controls on the left, the car on top and the chat below. A draggable divider separates the car and the chat.

In this mode the left panel lists projects, versions and downloads in place of the file browser and spec map buttons. Camera and background controls stay.

- Only the user moves the camera. A new build swaps the paint and leaves the camera alone.
- The agent checks its work with its own renders, which appear in the chat.
- A message sent during a run reaches the agent after its current step (the SDK's `steer()`). Stop cancels the run and any child process.
- A project keeps working when you switch to another one.
- The chat shows token use and cost. There is no spending cap.

### Projects and versions

Projects live in a `projects` folder in irpaint's data folder, next to the car data, or on a volume in Docker. An option changes the location.

```text
projects/<id>/
  project.json     name, car
  design.ts        the current design
  uploads/         concept art
  session/         the pi session
  versions/<n>/    design.ts, car.tga, car_spec.tga, previews/
```

Each successful build saves a version. Clicking one previews it, and restoring it copies its `design.ts` back as the current design. Write a version to a temporary folder and rename it when complete, so the page never loads half a file.

For new paints, the agent builds `design.ts` from named layers. The file keeps each layer's source, order, visibility, opacity and lock, including hidden layers. Restoring a version restores that stack. A single-layer preview doesn't change the design or add a version. Older `design.ts` files still run as written.

### Building a paint

1. Get the car's template, downloading it on first use.
2. Read the car's geometry from `cars.irpack`, build the position map and fill its holes. Cache the result per car.
3. Run the project's `design.ts` in a child process. It returns a colour and finish for each texel.
4. Add the template's trim, then write the paint and the spec map.
5. Run the checks (missed texels, left/right difference) and render a contact sheet with the existing renderer.
6. Return the check results and the sheet to the agent, and save the version.

The Python scripts read meshes from the private captures repository. `cars.irpack` already has the mesh positions, indices and UVs, so the new engine uses those. The pack stores UVs as 16-bit integers, so expect small differences from the Python output, and measure them.

### Tools and skills

The agent gets pi's file tools and no shell, plus tools to measure the car, build, check and render, keep notes on the design, copy, move and delete files, edit images, set lettering in Google Fonts, trace bitmaps, compare images and export a design collage.

The two skills in the liveries repository become one built-in skill, rewritten for these tools and `design.ts`. Two rules change:

- A design no longer has to work on every car. It should still place artwork from measured features (arches, wings, number panels), not fixed coordinates.
- Sponsor text and stickers follow the user's request. If they don't say, lettering in concept art is placeholder.

Users can add skills in a `skills` folder in irpaint's data folder. irpaint keeps its own logins and settings and does not load the user's pi extensions, prompts or login.

### Templates

Templates come from iRacing's CDN. We find the links on <https://www.tradingpaints.com/cartemplates>, so a change to that page can break new downloads. Templates already downloaded keep working.

They are iRacing's artwork, so we never ship or commit them, and never include them in a download.

### Downloads

A version downloads as a zip:

- paint TGA
- spec map TGA
- spec map `.mip` (from `specToMip`)
- preview images
- `design.ts`

There is no series decals file. If the user has set a customer ID, files are named for iRacing, such as `car_123456.tga`. The zip needs a note that iRacing may overwrite the `.mip` if the spec TGA sits beside it.

## Security

The agent runs code with the user's permissions, and irpaint has no login. This is a deliberate choice. Anyone who can reach the port can run commands as that user and spend their model credit.

- AI mode is on by default. When irpaint listens beyond localhost, it prints a warning that says exactly that.
- The Docker example keeps publishing the port on `127.0.0.1` only.
- Agent routes reject requests from other origins. The server has a `Host` check today but no `Origin` check, so without this any website open in the browser could send prompts to the agent.
- Uploads are limited by size and image type, and file names cannot leave the project folder.
- Model keys never go to the page, the session files or a download.

Concept art and web pages can carry instructions aimed at the agent. Docker is the answer for users who worry about that, with only the needed folders mounted.

## Docker

The image is a slim Debian base with ripgrep and fd for the agent's search tools, running as a non-root user. That makes the image larger for people who only want the viewer.

It needs a persistent volume for projects, templates, logins and skills. The iRacing paint folder stays read-only.

## Build order

1. **Engine.** Port symmetry, hole and arch fitting, then template handling, build and checks.
2. **Agent.** Sessions, livery tools, the built-in skill and model keys.
3. **Projects.** Storage, versions, uploads and downloads.
4. **Page.** Chat, left panel and live preview.
5. **Packaging.** Release binaries, the Docker image and the README. The CLI commands don't change.

## Testing

Signal Break is the baseline. It stays in Python and is not shipped.

- **Engine.** Compare positions, filled holes, arches, trim and spec channels with the Python engine for the 992, 963 and F3. Set tolerances from the measured UV rounding.
- **Agent.** Use a fake local model to cover tool calls, steering, stop, restart in mid-run and two projects at once.
- **Server.** Cover cross-origin requests, path traversal, oversized files and files that aren't images.
- **CLI.** Existing tests pass unchanged, and `irpaint --help` lists no new commands. CLI commands never start the agent or create project folders.
- **Page.** Turn the car while a reply streams, and confirm the camera holds when a build lands.
- **Release.** Build a paint with each platform's binary and the Docker image, with no Bun, Node or Python installed.
- **End to end.** Give the agent the Signal Break art, compare its 992 with the Python version by eye, then ask for one change. This needs a real model login.
