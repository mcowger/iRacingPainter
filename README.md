# irpaint

**Preview custom iRacing paints in 3D without launching iRacing.** Save a change in your editor and watch it appear on the car. Rotate the car to check a seam, zoom in on a sponsor logo or export a set of views to share with your team.

[Download irpaint](https://github.com/mcowger/iRacingPainter/releases/latest) · [Available cars](#cars-available) · [How it works](#how-it-works) · [Contribute a car](CAPTURE.md)

![The irpaint web viewer showing an orange and navy Porsche 963 GTP in a hangar, with camera and paint controls on the left](docs/images/viewer.webp)

## Quick start

[Download the latest release](https://github.com/mcowger/iRacingPainter/releases/latest) for **Windows x64**, **macOS Apple silicon** or **Linux x64/arm64**. Unpack the archive and open a terminal in that folder. The same program runs the browser viewer and the command-line renderer.

**Windows (PowerShell)**

```powershell
.\irpaint.exe --web --root "$HOME\Documents\iRacing\paint"
```

**macOS or Linux**

```sh
./irpaint --web --root ~/Documents/iRacing/paint
```

Use any existing folder of paints for `--root`, or omit it to use the current folder. On macOS the binary is unsigned. If you trust the download, run `xattr -d com.apple.quarantine irpaint` before starting it.

1. Open the address printed in the terminal, usually `http://127.0.0.1:3000`. Choose **Download car data** if prompted.
2. Pick a car. Open a paint from the file list or drop an image onto the viewer.
3. Drag to rotate. For live updates, open the file from the list and save changes in your editor.

You need a browser with WebGL2 for the viewer. The [command line](#command-line) renders on the CPU. Neither needs an iRacing installation or access to the original captures.

## Preview a paint

| To check… | In the viewer |
| --- | --- |
| A stripe that crosses a panel gap | Turn off **Lock to golden angles**, then rotate and zoom in. |
| The same angle after each edit | Leave the lock on. Pick a height from the side diagram and a direction from the overhead diagram. Drag or use the arrow keys to step between cameras. |
| Number placement | Toggle **Show numbers and plates** and **Show driver names** independently. A disabled switch means the car has no separate layer for that marking. |
| A finished design | Pick a **Background**, then use **Download image** to save the view as a PNG. |

Paints can be TGA, PNG, JPEG, WebP, BMP, TIFF or GIF. A **golden angle** is one of the 50 camera positions captured in Paint Shop. Between them, irpaint estimates the view.

<details>
<summary>File handling, saved uploads and direct links</summary>

The file list shows the selected car's folder and its uploads. Choose **Show all car folders** to browse the rest. Only images under the configured roots and uploads folder are available.

Dropped files are previews until you choose **Save to server**. Saved uploads go in `uploads/<car>/` under the first `--root`. Change that with `--uploads` or `IRPAINT_UPLOADS`. The viewer asks before overwriting a file and can delete only saved uploads.

Bookmark a view with `?car=<id>&paint=<path>`. Optional parameters include `&spec=<path>`, `&background=garage` and `&lock=0` for free rotation.

</details>

### Spec maps

Open or drop a `car_spec.tga` or `car_spec_<customer>.tga` alongside your paint to preview the finish. Use a **1024 × 1024** or **2048 × 2048** TGA. [iRacing's channel layout](https://www.iracing.com/custom-paint-textures/) uses red for metallic, green for roughness, blue for clear coat and alpha for the specular mask.

Choose **Spec map TGA to .mip** to download the file iRacing uses. Copy it to the car's folder in `Documents/iRacing/paint`. Move the matching spec TGA elsewhere first or iRacing may regenerate the MIP.

The preview approximates Paint Shop's lighting. Mirror finishes won't show sharp reflections of the selected background.

### Uploading to Trading Paints

When a paint is on the car (an opened file or an AI version), choose **Upload to Trading Paints** to put it in your private **My Paints** on Trading Paints. It becomes the selected paint for that car. With a spec map loaded (or from an AI version), its spec map is converted to `.mip` and included. Paint and spec maps must be **1024 × 1024** or **2048 × 2048**. Nothing is published to the public Showroom.

The first upload asks for your Trading Paints `site_login_v2` cookie; the gear button beside it changes or removes it later. Copy `site_login_v2` from a signed-in tradingpaints.com session in your browser's developer tools (Application → Cookies, or a `Cookie:` request header). The server checks the cookie against Trading Paints and stores it in `tradingpaints.json` beside your `irpaint` data. Uploads use Trading Paints' unofficial web endpoints and can break if Trading Paints changes them. Only use irpaint's server on machines you trust: anyone who can reach it can use the stored cookie to upload to your account.

## AI Assisted Creation

In a browser, choose **AI Assisted Creation**, name a project and pick a car. Describe the design or attach reference art. You can rotate the preview as the agent works, ask for a change and go back to an earlier version.

The agent uses named layers for new paints. Try "Lock the base and stripes, then move the door sponsor forward" or "Show me the sponsor by itself." Ask in chat to change the order, opacity or visibility. Restoring a version brings back its layers and locks. The paint and spec files stay flat. Older designs still work as a single script.

The agent can inspect layers with `list_layers`, change them with `add_layer`, `edit_layer`, `remove_layer` and `set_layer_properties`, and show one with `preview_layer` without saving a version.

On a phone, drag the bar below the car to resize the preview. Drag the car to rotate it or pinch to zoom. Switch between **Chat**, **Versions** and **View** below the preview. Tap the back arrow by the project name to switch projects.

![An example Porsche project with a blank car and a draft request for an orange paint with a navy center stripe](docs/images/design.webp)

In **Model setup**, open **Anthropic**, **OpenAI** or **OpenAI Codex** under **Providers** to sign in with Claude Pro / Max, ChatGPT or Codex via ChatGPT. You can also use an API key. Signing in replaces that provider's saved key. Choose a model that accepts images after signing in. An optional **Image model** can generate or edit artwork. Usage limits and charges depend on the provider and plan.

Open the sign-in link in your browser. If irpaint runs in Docker or on another machine, choose copy code for Claude or device code for Codex. For ChatGPT, paste the final redirect URL into irpaint if the browser can't reach localhost. **Sign out** removes the subscription credential from this irpaint server.

**Export** includes the paint TGA, spec TGA and MIP, previews, design source, initial request, uploaded images and notes. The debug export also includes the conversation and tool calls in `conversation.jsonl.gz`. Review it for private information and server paths before sharing.

> [!WARNING]
> irpaint has no login. Keep it on localhost. Anyone who can reach the server can see paints, manage uploads and spend model credit. The agent has no shell, but its generated `design.ts` runs with the permissions of the account running irpaint. Use [Docker](#docker) to limit access to your files.

<details>
<summary>Model settings, network access and project storage</summary>

- Under **Model setup**, **Override endpoint** accepts a host such as `http://localhost:4000` to retain the provider's path, or a base URL such as `https://llm.example.com/v1` to replace it.
- Templates come from iRacing and fonts from [Google Fonts](https://fonts.google.com) on first use. The agent can trace artwork to SVG, edit and compare images, and assemble collages. You can save these files from chat.
- [Tavily](https://tavily.com) receives web searches. For more than the limited keyless rate, add a key under **Model setup** or set `TAVILY_API_KEY`.
- The agent can fetch pages and images from anywhere the server can reach, including your local network. Text in those sources or uploaded art can influence the agent.
- Projects, keys and settings live beside the data file by default. Set `--ai-dir` or `IRPAINT_AI_DIR` to change that. Put custom [pi skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) in `skills/` there.

</details>

## MCP for external agents

Run `irpaint --mcp` and connect a Streamable HTTP client to the printed URL (default `http://127.0.0.1:3000/api/ai/mcp`). Run `irpaint --web --mcp` to serve the viewer on the same port. `--web` alone leaves MCP off. No model, API key or irpaint project is needed.

> [!WARNING]
> Only allow trusted clients. The server has no login. `build_paint` runs TypeScript with the server user's permissions. The workspace root limits tool paths, but it doesn't sandbox a design.

Start irpaint in the folder the agent works in, or set `IRPAINT_MCP_ROOT` to that folder. This is independent of the web viewer's `--root`. In Docker, mount the shared folder and set `IRPAINT_MCP_ROOT` to its path inside the container. Pass relative paths without symlinks. Output files replace existing files of the same name.

1. Read `irpaint://skills/livery-design`. Call `list_cars` for IDs and `describe_car` for measurements and template layers. The same data is available at `irpaint://cars` and `irpaint://cars/{car}`.
2. Write `design.ts` with your own file tools. Call `build_paint` with `{"car":"<car ID>","design":"design.ts","output":"build"}`. It returns previews and writes `car.tga`, `car_spec.tga`, `report.json` and `previews/` under `build/`. Use another output folder to keep the previous build.
3. Inspect any paint with `render_paint` or `ortho_view`. For example, call `render_paint` with `{"car":"<car ID>","paint":"build/car.tga","spec":"build/car_spec.tga","views":["front"],"output":"front.png"}`.

Artwork tools: `image_colors`, `diff_images`, `trace_image`, `edit_image`, `search_fonts`, `text_to_shapes` and `export_collage`. The agent manages its own files and history.

The server also offers `design_livery`, `refine_livery` and `review_livery` prompts and references under `irpaint://reference/` (`design-api`, `coordinates`, `spec-maps`, `cameras`).

## How it works

iRacing gives painters a flat template, but it doesn't publish the 3D car model. A stripe that looks straight in the template can jump sideways where the door meets the fender. To see why, you need to know which part of the flat image lands on each panel.

**The trick is to make the paint itself tell you.** The capture tool swaps in six patterns of colored stripes and photographs each one from the same position. Read the colors at one pixel across those six pictures and you get a code for a small square on the template. Repeat that process from 50 angles and you can recognize the same square from different sides of the car.

![Four views of the Porsche 963 at the same angle with progressively finer colored stripes covering the bodywork](docs/images/stripes.webp)

*Four of the six Gray-code paints, rendered on the reconstructed Porsche 963. The broad bands locate a region of the template. The finer stripes narrow it down.*

1. **Find the cameras.** Instead of guessing which details match between pictures, irpaint gives COLMAP the matching paint squares. A technique called *Structure from Motion* estimates the camera positions and the 3D locations of those squares.
2. **Build the bodywork.** The mesh keeps each square's original template coordinates. Separate white and black paints record shading and reveal parts that don't take paint, like tires and glass.
3. **Reuse the result.** The public car pack stores the reconstructed surfaces and combines lighting and trim from all 50 angles. It contains no original screenshots. Once a car is in the pack, you can try as many liveries as you like without capturing it again.

The preview is best for checking layout. Highlights are softer than in Paint Shop, and fine parts like wing supports can disappear. Check the finished livery in iRacing before racing.

<details>
<summary>Accuracy measurements and known limits</summary>

To measure accuracy between angles, five views were left out of a trial model of each car, then predicted and compared with the Paint Shop's own render of one livery per car. These are average differences over the painted areas, out of 255, so lower is better:

| View left out | 963 | 911 | P217 |
|---|---|---|---|
| Front quarter, 23° up (`orbit4_06`) | 9.7 | 11.2 | 5.3 |
| Front, 51° up (`orbit2_02`) | 6.7 | 7.8 | 5.8 |
| Rear quarter, 51° up (`orbit2_05`) | 8.2 | 10.4 | 7.5 |
| Rear, 66° up (`orbit3_05`) | 9.5 | 9.5 | 11.3 |
| Low rear, 8° up (`orbit0_10`) | 13.5 | 15.7 | 28.0 |

The liveries differ, so compare the cars only roughly. Glass, tires and trim are less accurate, at about 14 to 28. These figures are for rendering from the captured pictures, not the published pack. The models in `captures/` use all 50 views.

**Known limits**

- Some cars were captured with their owner's spec map in place, which tints their previews, with or without a spec map.
- Older captures can include a fixed car number and number panel. Glass and tires are the same on every paint.
- Edges can be slightly jagged, and wheel arches and windows are rough.
- Thin parts can be ragged or missing, such as the 911's wing supports and antennas and the P217's front splitter.
- The P217 is weakest from low behind, with ragged edges around the rear wing and deck.
- The 911 shows a pale gap at one edge of the windscreen from some front angles.

The spec model was fitted to uniform finishes on the 911. Error averaged about 2 levels out of 255 for a held-out camera and 6 for held-out finishes, mostly half-metallic ones.

</details>

## Cars available

The repository includes **30 cars**. Run `irpaint cars` to see what's installed on your machine. If a car is missing, check **Update car data** or [contribute a capture](CAPTURE.md).

<details>
<summary>Show all 30 cars and their iRacing paint folders</summary>

| Car | Paint folder / CLI ID |
| --- | --- |
| Acura ARX-06 GTP | `acuraarx06gtp` |
| Acura NSX GT3 EVO 22 | `acuransxevo22gt3` |
| Aston Martin Vantage GT3 EVO | `amvantageevogt3` |
| Aston Martin Vantage GT4 | `amvantagegt4` |
| Audi R8 LMS EVO II GT3 | `audir8lmsevo2gt3` |
| Audi RS3 LMS Gen2 TCR | `audirs3lmsgen2` |
| BMW M Hybrid V8 (Evo) | `bmwlmdh` |
| BMW M2 Racing (G87) | `bmwm2g87` |
| BMW M4 GT3 EVO | `bmwm4gt3` |
| Cadillac CTS-V Racecar | `cadillacctsvr` |
| Cadillac V-Series.R GTP | `cadillacvseriesrgtp` |
| Caterham 420R | `caterham caterham420r` |
| Caterham Academy | `caterham caterhamacademy` |
| Dallara F3 | `dallaraf3` |
| Dallara P217 | `dallarap217` |
| Ferrari 296 Challenge | `ferrari296challenge` |
| Ferrari 296 GT3 | `ferrari296gt3` |
| Ford Mustang GT3 | `fordmustanggt3` |
| FIA F4 | `formulair04` |
| Formula Vee - Classic | `formulavee` |
| Ligier JS P320 | `ligierjsp320` |
| Lotus 79 | `lotus79` |
| McLaren 570S GT4 | `mclaren570sgt4` |
| Mercedes-AMG GT3 2020 | `mercedesamgevogt3` |
| Global Mazda MX-5 Cup | `mx5 mx52016` |
| Porsche 963 GTP | `porsche963gtp` |
| Porsche 911 Cup (992.2) | `porsche9922cup` |
| Porsche 911 GT3 R (992) | `porsche992rgt3` |
| Street Stock - Panther C1 | `streetstock` |
| Supercars Ford Mustang Gen 3 | `supercars fordmustanggen3` |

</details>

## Command line

Run `irpaint download` once if you haven't downloaded the car pack in the viewer. These examples assume `irpaint` is on your path. Otherwise use `./irpaint` or `.\irpaint.exe` from the extracted folder.

```sh
irpaint cars
irpaint views --car 963
irpaint render car_123456.tga --car 963 --sheet --output sheet.png
irpaint render livery.png --car p217 --view front-right --view rear-left-mid --output shot.png
irpaint render livery.png --car porsche992rgt3 --azimuth 30 --elevation 20 --output angle.jpg
irpaint render livery.png --car 963 --view right --zoom 2.5 --focus 0.68,0.5 --output fender.png
irpaint render livery.png --car 963 --background hangar --output hangar.jpg
irpaint render car_123456.tga --car 963 --spec car_spec_123456.tga --output finish.png
irpaint spec2mip car_spec_123456.tga
```

- **Car:** omit `--car` if the parent folder of the paint matches the car's ID. Quote IDs containing spaces.
- **View:** `--view` selects the nearest captured camera. Use `front`, `front-right`, `right` and so on, optionally with `-mid` or `-high`. There are also `top` and `default`. For a free angle use `--azimuth` and `--elevation`.
- **Framing:** `--zoom` accepts 1 to 4. `--focus x,y` centers on a point measured from the top left as fractions of the original width and height. `--sheet` combines views into one image.
- **Output:** `spec2mip` writes beside the TGA unless you pass `--output`. Use `--json` for machine-readable results and errors. Exit code 2 means a usage error, 1 another failure.

### Backgrounds

Pick **Background** in the viewer or use `--background <id>` to change the setting without changing the car's lighting.

| Location | Background ID |
|---|---|
| Service garage, hangar or warehouse | `garage`, `hangar`, `warehouse` |
| Zwartkops Raceway | `straight-sunset`, `start-morning`, `curve-morning`, `curve-sunset`, `pit` |
| Skidpan | `skidpan` |

The [Poly Haven](https://polyhaven.com) panoramas are CC0 and bundled from `viewer/backgrounds/` via Git LFS.

<details>
<summary>Data locations, downloads and updates</summary>

`irpaint download` saves `cars.irpack` in `%LOCALAPPDATA%\irpaint` on Windows or `$XDG_DATA_HOME/irpaint` (default `~/.local/share/irpaint`) on macOS and Linux. irpaint looks there first, then beside the executable. Override the path with `--data` or `IRPAINT_DATA`, and the download URL with `IRPAINT_DATA_URL`.

Release builds fetch their matching data file. Source builds fetch the latest release. The web viewer offers **Update car data** when the latest release checksum differs and both file and folder are writable. It keeps the old file if it can't read the new format.

**Private detailed captures:** The optional `cars-full.irpack` retains the captured pictures. Never publish it. With access to the private repository, use **Get detailed captures** or `irpaint download --detailed`. Authenticate on the server with `GH_TOKEN`, `GITHUB_TOKEN` or `gh auth login`. Anyone with access to the server can trigger this download and see the results.

irpaint looks beside the regular pack, beside the program and in `captures/`. Set `IRPAINT_DETAILED_DATA` to change the location. The viewer lists cars from both packs and offers **Update detailed captures**. Turn off **Detailed captures** for the public version. On the CLI, use `--no-detailed` to skip the detailed pack or `--detailed` to require it. `irpaint cars` reports availability.

</details>

## Docker

The [Compose example](docker-compose.example.yml) runs `ghcr.io/mcowger/iracingpainter` on x64 or arm64. Put `cars.irpack` from the release in `dist/` or fetch it with `git lfs pull`.

```sh
cp docker-compose.example.yml docker-compose.yml
# Set the paint folder in docker-compose.yml before starting the server.
docker compose up
```

Open `http://localhost:3000`. The container runs as user 65532, which needs read access to the paints. Adjust `user:` if necessary. Named volumes preserve uploads in `/uploads` and AI projects, templates and keys in `/ai`.

To download the pack from the viewer instead, replace the data file mount with `irpaint-data:/data` and declare `irpaint-data:` in the top-level `volumes:` section. Keep the default localhost binding. Like `--host 0.0.0.0` outside Docker, publishing the port to your network exposes the server without authentication.

## Add a car

**Own a car that's missing?** Follow the [Windows capture guide](CAPTURE.md). You need the car in iRacing's Paint Shop and `irpaint-capture.exe` from the newest [capture release](https://github.com/mcowger/iRacingPainter/releases?q=capture-v), not the source code. Allow up to an hour per car. Keep Paint Shop visible and leave the mouse and keyboard alone during capture.

```powershell
.\irpaint-capture.exe --car "Porsche 963 GTP" --customer 123456
```

Press **Ctrl+Alt+Q** to stop. Run the same command to resume. The program retries blank frames and poor stripe readings before moving the camera. If it creates a separate `irpaint-<car>-debug-<timestamp>.zip` on the desktop, review it before sharing. It can include the whole Paint Shop window.

<details>
<summary>Troubleshooting interrupted or incomplete captures</summary>

- **It stopped partway:** run the same command again. Finished views are kept.
- **"the camera did not move":** a window is probably covering Paint Shop. Close it and run the same command again; the view before it is captured again too.
- **"did not show the new paint":** Paint Shop did not reload the paint within 30 seconds. Check that it is open and unobstructed, then run the same command again.
- **A window covers a finished view:** the script only notices windows that block a camera move. In the capture's `metadata.json`, delete that view's entry and every entry after it from `views`, then run the same command again.
- **"refusing: … .bak already exists":** an earlier run was cut off before it could restore your files. In `Documents/iRacing/paint/<paint folder>` on the iRacing PC, the `.bak` files hold your original paint or spec maps. Remove the `.bak` suffix from each, replacing the temporary files, then run the command again.

</details>

<details>
<summary>Capture settings, file layout and camera angles</summary>

The capture tool takes 50 views in five rings:

| Ring | Views | Degrees above the horizon |
|---|---|---|
| `orbit0` | 16 | about 7 |
| `orbit1` | 8 | about 36 |
| `orbit2` | 8 | about 51 |
| `orbit3` | 6 | about 66 |
| `orbit4` | 12 | about 23 |

- `--car` takes the car's display name in Paint Shop or its paint folder name, or a unique part of either; `capture_tools/car_paths.json` lists them. `--customer` is the iRacing customer ID in the paint's file name. Without either, the program asks.
- If the output directory (`--output`, by default `Documents\irpaint-captures\<paint folder>`) already has captures, the views in it are kept and only the missing ones are added. It must hold the same car, captured with the same settings and rings.
- `--reference <livery.tga>` also captures a real livery in all three stamp states for comparison. These pictures aren't used to build the model.
- `--check` only selects the car and checks the layout.
- Capture checks each view before moving the camera. If it can't read the stripes reliably, it tries twice more and keeps the best set. Blank frames get up to 10 retries.
- Capture uses a uniform spec map. It captures the base paint without stamps, then repeats white and black with stamps alone and with stamps and driver names together. It restores the switches and your paint and spec files (`.tga` and `.mip`) afterward, including after errors.
- To restart an unfinished capture made before separate stamp layers, use `--output` with a new folder.

The output directory holds:

- `orbit<ring>_<view>/`: one folder per view, with `white.png`, `black.png`, `code0.png` … `code5.png`, and `reference.png` if requested. White, black and reference also have `-stamps.png` and `-name.png` versions.
- `white.tga`, `black.tga`, `code0.tga` … `code5.tga`: the paints that were shown
- `neutral.mip`: the uniform spec map used for every view
- `metadata.json`: the car, capture settings, and the finished views in order, each with its total drag from the default view

The processed zip includes `stamps.json` with the number match score and regions to review, and `stamps.png` with numbers in magenta and driver names in cyan. Check these before publishing.

To add angles for every car, append rings to `ORBITS` in `viewer/src/capture/orbits.ts`. Changing or reordering the existing ones would stop older captures from being extended.

Use the same `--reference` setting when resuming. A separate `--spec` capture supplies the measurements for `bun run spec-fit`.

</details>

## Build from source

From the repository root, install Bun and Git LFS with [mise](https://mise.jdx.dev/), then fetch the public assets. **No private checkout is needed to run the viewer.**

```sh
mise install
git lfs install --local
git lfs pull
cd viewer
bun install --frozen-lockfile
bun run compile
../dist/irpaint --web --data ../dist/cars.irpack --root ~/Documents/iRacing/paint
```

### Development

Run these commands from `viewer/`:

| Command | Purpose |
| --- | --- |
| `bun run dev` | Run the server and reload on source changes. |
| `bun run typecheck` · `bun run lint` · `bun run format` | Check types, fix lint issues and format code. |
| `bun test` | Run the tests. Pack-dependent tests skip if data is missing. |
| `bun run compile` | Build the standalone viewer and CLI. |
| `bun run compile:capture` | Cross-compile the Windows x64 capture tool, including OCR. |

`bun install` sets up the pre-commit hook. Keep the [CPU renderer](viewer/src/core/render.ts) and [WebGL renderer](viewer/src/web/gl.ts) in sync. `GET /api/health` returns `built`, `started` and `pid`. In development, `built` reflects the latest source change. Don't commit `.env` or `.omp/mcp.json`.

<details>
<summary>Source layout and private captures</summary>

- [Viewer and CLI](viewer/src) share rendering and data formats in [core](viewer/src/core). The [AI design notes](docs/ai-assisted-creation.md) describe project and agent architecture.
- [Capture](viewer/src/capture) drives Paint Shop. [Mesh](viewer/src/mesh) reconstructs the car. [Bake](viewer/src/bake) prepares data for the viewer. [Spec fitting](viewer/src/spec-fit) estimates finish shading.
- [Capture tools](capture_tools) holds the car list, worktree setup and publishing scripts.
- To add a backdrop, trace its clear floor on a 2048 × 1024 panorama in `viewer/src/core/background.ts` and import the image in `background-files.ts`. The renderer projects it onto a flat floor and upright walls.

Raw Paint Shop pictures and full packs stay in a **private** repository. With access, run `git clone https://github.com/mcowger/iRacingPainter-captures.git captures` from the repository root. In worktrees, `capture_tools/setup_worktree.sh` links the shared checkout. Paseo runs this automatically. Otherwise supply your own `captures/<paint folder>/` and `mesh/` subdirectory for baking.

</details>

<details>
<summary>Import a contribution and verify the model</summary>

From `viewer/`, run:

```sh
bun run import "/path/to/irpaint-porsche963gtp-processed.zip"
```

- A **processed ZIP** updates `dist/cars.irpack` and `captures/cars-full.irpack`. Both must already exist. Check `stamps.json` for uncertain regions and `stamps.png` for numbers (magenta) and driver names (cyan).
- A **full ZIP** goes into `captures/<paint folder>/` and builds the mesh. The destination must not already exist. Inspect several frames for obstructions. The ends of the car can leave the frame at high angles. Run `bun run cars` to bake the model, replacing any processed version.
- For a **manual capture**, copy the car folder from `Documents\irpaint-captures` to `captures/` in the repository. Build the mesh as shown below, then run `bun run cars`.

Look for 50 posed views and mean reprojection error near 0.2 px. Shadow overlap has typically been 64–80%. A much lower value can indicate an obstruction. Preview several angles and compare against any `reference.png` files before publishing.

```sh
../dist/irpaint render livery.png --car 963 --data ../dist/cars.irpack --no-detailed --sheet --output check.png
```

</details>

<details>
<summary>Build a car mesh manually</summary>

From the repository root:

```sh
cd viewer
bun run mesh ../captures/porsche963gtp --output ../captures/porsche963gtp/mesh
```

Runs locally on the CPU, without iRacing, using all cores (`--workers <count>` to limit them). Z is up, and the cameras orbit at a radius of 4.05 model units. Writes:

- `mesh.obj`: the painted bodywork, with texture coordinates that match the paint file. Surfaces seen by fewer than two views, or only at steep angles, are left as holes.
- `shell.obj`: a rougher closed shape of the whole car, including tires and glass
- `cameras.json`: the camera position of each captured view, the floor height and the shadow direction
- `outline_*.png` and `backdrop_*.png`: the car's outline in each view, and the scene without the car

</details>

<details>
<summary>Check number reconstruction offline</summary>

From `viewer/`, run `bun src/capture/reconstruct.ts <new-output-folder> <trial-folder>...` to check paired Paint Shop screenshots. This experiment uses a different folder layout from production captures.

Each trial needs `orbit0_00/` and `orbit0_06/` at the usual side angles. Each view needs `black-00.png`, `black-10.png`, `white-00.png` and `white-10.png`. `00` means stamps off and `10` means stamps on. Leave names off and keep the camera fixed. Include either:

- `busy-00.png` and `busy-10.png` for a different paint to check the reconstruction, or
- `black-repeat.png` and `white-repeat.png` with stamps off again to check camera stability only.

For cars with roof numbers, put three overhead views with the same files in `roof/orbit0_00/`, `roof/orbit0_02/` and `roof/orbit0_04/`.

The command writes one numbered folder per successful input, in argument order starting at 0. Compare `on.png`, `off.png` and `mask.png` in each view. `report.json` lists the matches and any uncertain regions left in place. Exit 0 means no flags, 2 means review uncertain regions, and 1 means at least one input failed. A failure leaves no output for that input and the batch continues. The command never updates a car pack.

</details>

<details>
<summary>Rebuild and publish car packs</summary>

Run `bun run cars` in `viewer/` to build both packs without committing. It reuses unchanged models, even if the bake code changed. For a full rebake run `bun run bake --force` then `bun run pack`, and repeat with `bake:full` and `pack:full`.

To drop cars or change the pack format, back up both packs and keep the original processed ZIPs. Rebuild from an empty pair of output paths with `bun run cars`, then reimport processed-only cars. They have no raw captures to bake.

**Publishing changes shared data.** Check the private working tree first. `bun run publish-cars "feat: add <car>"` rebuilds both packs, stages all private changes, commits and pushes the private repository, commits `dist/cars.irpack` here and updates the latest release's car data. The [release data script](capture_tools/release_data.sh) refuses incompatible format changes. Update the car list above and push the public commits separately.

</details>

### Releases

- [Application](.github/workflows/release.yml): a `v*` tag tests and builds the platform archives, Docker image, public car pack and checksums. Tags such as `v1.0.0-rc1` create prereleases.
- [Capture tool](.github/workflows/capture.yml): each `capture-v*` tag publishes the Windows executable in its own [capture release](https://github.com/mcowger/iRacingPainter/releases?q=capture-v). The application stays marked **Latest**. Match the latest application version. If that tag is taken, bump the patch within the same major and minor.

## License

The [MIT License](LICENSE) covers the code, not `dist/cars.irpack`, which is derived from iRacing's artwork. This project is not affiliated with iRacing.
