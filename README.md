# iRacingPaint capture tools

## Why this exists

iRacing allows custom car paints and provides TGA templates to work from. But as far as we can tell, the only way to see a paint on the car is to copy it to the Windows machine running iRacing, start iRacing, open the Paint Shop, and look at the preview there. iRacing doesn't publish 3D models of the cars either, so there is nothing to render a paint on elsewhere. That makes it slow to iterate on a design, and hard to let AI models be creative with one.

These tools capture what is needed from the Paint Shop once per car. After that, paints can be previewed on any machine, without iRacing.

## Install

Get `irpaint`, one program for both the command line and the web, for Windows (x64), macOS (Apple silicon) or Linux (x64, arm64) from the [releases page](https://github.com/mcowger/iRacingPainter/releases), unpack it, then fetch the car data (`cars.irpack`, about 38 MB):

```sh
./irpaint download
./irpaint --web --root ~/Documents/iRacing/paint
```

You can skip `irpaint download` and use the **Download car data** button on the web page instead. The program is not signed: on macOS, run `xattr -d com.apple.quarantine irpaint` first.

## Quick start from source

```sh
mise install && git lfs install --local && git lfs pull
cd viewer && bun install && bun run compile && cd ..
dist/irpaint --web --root ~/Documents/iRacing/paint
```

`GET /api/health` answers with when the program was built (`built`; under `bun run dev`, when a source file last changed), when this server started and its process id.

Open the printed address, pick a car and open a paint. This needs neither iRacing nor the private captures. See [Packaged viewer](#packaged-viewer-cli-and-web) for the command line and Docker.

### Cars available

| Car | Folder name |
|---|---|
| Porsche 963 GTP | `porsche963gtp` |
| Porsche 911 GT3 R (992) | `porsche992rgt3` |
| Dallara P217 (LMP2) | `dallarap217` |
| Acura NSX GT3 EVO 22 | `acuransxevo22gt3` |
| BMW M4 GT3 EVO | `bmwm4gt3` |
| Ferrari 296 GT3 | `ferrari296gt3` |
| Mercedes-AMG GT3 2020 | `mercedesamgevogt3` |
| BMW M Hybrid V8 | `bmwlmdh` |
| Cadillac CTS-V Racecar | `cadillacctsvr` |
| Dallara F3 | `dallaraf3` |
| Acura ARX-06 GTP | `acuraarx06gtp` |
| Supercars Ford Mustang Gen 3 | `supercars fordmustanggen3` |
| McLaren 570S GT4 | `mclaren570sgt4` |
| Aston Martin Vantage GT4 | `amvantagegt4` |
| Audi RS3 LMS Gen2 TCR | `audirs3lmsgen2` |
| BMW M2 Racing (G87) | `bmwm2g87` |
| Caterham Academy | `caterham caterhamacademy` |
| Caterham 420R | `caterham caterham420r` |
| Ferrari 296 Challenge | `ferrari296challenge` |
| FIA F4 | `formulair04` |
| Formula Vee - Classic | `formulavee` |
| Global Mazda MX-5 Cup | `mx5 mx52016` |
| Ligier JS P320 | `ligierjsp320` |
| Lotus 79 | `lotus79` |
| Porsche 911 Cup (992.2) | `porsche9922cup` |

Each was captured from 50 angles. For any other car, see [Add a car](#add-a-car).

### What is where

| Path | Contents |
|---|---|
| `viewer/` | the command-line renderer and web viewer |
| `dist/cars.irpack` | the cars, in Git LFS, ready for the viewer. It holds no captured pictures: lighting and trim are averages of all 50 views, laid out on each car's surface |
| `capture_tools/` | the list of cars, and scripts for worktrees and publishing the car data |
| `captures/` | not part of this repository: a clone of the one holding the Paint Shop captures and the models made from them |

The captures are iRacing's artwork, so their repository is **private**. Everything in [Quick start](#quick-start) works without it. With access to it, run `git clone https://github.com/mcowger/iRacingPainter-captures.git captures` here (about 3.9 GB, with Git LFS). In a `git worktree`, run `capture_tools/setup_worktree.sh` (Paseo does this itself): it links to the main checkout's captures, so all worktrees share one copy. Without the captures, `bun run bake` needs cars you captured yourself, in the same layout: `captures/<paint folder>/`, with the model in its `mesh/` folder.

### Which script does what

Cars are captured on the iRacing PC by `irpaint-capture.exe` ([`viewer/src/capture`](viewer/src/capture)) and modeled by `bun run mesh` ([`viewer/src/mesh`](viewer/src/mesh)). Everything after that runs in `viewer/` with Bun.

| Program | Purpose | Needs the iRacing PC |
|---|---|---|
| `irpaint-capture.exe` | Capture a car from 50 angles, or with `--spec` under test spec maps | yes |
| `bun run mesh` | Turn those captures into a 3D model | no |
| `bun run bake`, `bake:full` | Package the cars for the [compiled CLI and web viewer](#packaged-viewer-cli-and-web) ([`viewer/src/bake`](viewer/src/bake)) | no |
| `bun run spec-fit` | Fit the viewer's spec map shading to `--spec` captures ([`viewer/src/spec-fit`](viewer/src/spec-fit)) | no |

## Packaged viewer: CLI, web and MCP

`cd viewer && bun install && bun run compile` makes `dist/irpaint`, which does not need iRacing:

| Command | What it is |
|---|---|
| `irpaint render` and friends | command-line renderer (no GPU needed) |
| `irpaint --web` | web server with a live 3D preview (needs WebGL2 in the browser) |
| `irpaint --mcp` | MCP server for external agents, without the web viewer |
| `irpaint --web --mcp` | web viewer and MCP on the same port |

All modes read `dist/cars.irpack`. With the captures, `bun run cars` rebuilds it and `captures/cars-full.irpack`.

`irpaint download` puts `cars.irpack` in `%LOCALAPPDATA%\irpaint` on Windows, and in `$XDG_DATA_HOME/irpaint` (default `~/.local/share/irpaint`) on macOS and Linux. The program looks there first, then beside itself; `--data` or `IRPAINT_DATA` points elsewhere. A released program gets the file from its own release, and one built from source gets the latest. `IRPAINT_DATA_URL` downloads from somewhere else.

The web page shows **Update car data** when the file differs from the latest release's (going by its `SHA256SUMS`), and the server can write both the file and its folder. A newer file in a format the program cannot read is refused, and the old one kept.

In the web viewer, **Show numbers and plates** and **Show driver names** are independent. Both start off. A disabled switch means the selected car data has no separate layer for that marking. Older captures can have permanent numbers.

### Command line

```sh
dist/irpaint download
dist/irpaint cars
dist/irpaint views --car 963
dist/irpaint render car_123456.tga --car 963 --sheet --output sheet.png
dist/irpaint render livery.png --car p217 --view front-right --view rear-left-mid --output shot.png
dist/irpaint render livery.png --car 911 --azimuth 30 --elevation 20 --output angle.jpg
dist/irpaint render livery.png --car 911 --view right --zoom 2.5 --focus 0.68,0.5 --output fender.png
dist/irpaint render livery.png --car 911 --background hangar --output hangar.jpg
```

- Paints can be TGA, PNG, JPEG, WebP, BMP, TIFF or GIF. `--car` can be left out if the paint sits in a folder named after the car, as in iRacing's `paint` directory.
- **Golden angles** (`--view`) are the captured camera positions. Presets are `front`, `front-right`, `right` and so on around the car, each also with `-mid` and `-high`, plus `top` and `default`. A preset is the nearest captured view, so `front` can be some degrees off dead ahead; `irpaint views` lists the real angles.
- **Free angles** (`--azimuth`, `--elevation`) are interpolated between the captured ones.
- `--zoom` (1 to 4) magnifies a golden or free angle, to check details. `--focus x,y` picks the point of the unzoomed picture to centre on, as fractions of its width and height from the top left.
- `--sheet` puts several views in one image. `--json` gives machine-readable results and errors. Usage errors exit with 2, other errors with 1.
- `--background garage`, `hangar` or `warehouse` puts the car in a [location](#backgrounds).

### Spec maps

To see a paint with a spec map, give its TGA to `irpaint render --spec`, or in the web viewer open a `car_spec.tga` or `car_spec_<customer>.tga` as you would a paint: pick it from the file list (it is reloaded when saved, and `&spec=<path>` links to it), or upload or drop it, and save it to the server. The TGA must be 1024 or 2048 pixels square: red is metallic, green roughness, blue clear coat and alpha the specular mask ([iRacing's description](https://www.iracing.com/custom-paint-textures/)).

```sh
dist/irpaint render car_123456.tga --car 911 --spec car_spec_123456.tga --output shiny.png
```

The effect is an approximation, fitted to Paint Shop's renders of the 911 under uniform spec maps (`irpaint-capture.exe --spec`, then `bun run spec-fit`). On a camera angle left out of the fit it was off by about 2 levels out of 255, and about 6 on spec values left out, mostly half-metallic ones. It cannot show sharp reflections of the surroundings in mirror-like finishes. Without a spec map, previews are unchanged.

iRacing itself reads spec maps as `car_spec_<customer>.mip`, which it normally makes from the `.tga`. `irpaint` can make it without iRacing:

```sh
dist/irpaint spec2mip car_spec_123456.tga
```

The `.mip` is written beside the TGA, or to `--output`. In the web viewer, **Spec map TGA to .mip** does the same and downloads the file.

Copy the `.mip` to the car's folder in `Documents/iRacing/paint`. Remove any `car_spec_<customer>.tga` there, or iRacing may replace your file with one made from it.

### Web

```sh
dist/irpaint --web --root ~/Documents/iRacing/paint
```

`GET /api/health` answers with when the program was built (`built`; under `bun run dev`, when a source file last changed), when this server started and its process id.

Open the printed address, pick a car, then open a paint from the server's disk or upload one. Drag to rotate. The page shows the captured angles as cameras around the car: pick a height in the side view, then a direction in the view from above, to see that exact view. The view starts locked to captured views (**Lock to golden angles**): dragging and the arrow keys step to the neighbouring camera, and zoom and free angles are off. Turn the lock button off for free rotation and zoom (`&lock=0` in the address). A file opened from disk is reloaded whenever it is saved. `?car=<id>&paint=<path>` links straight to a paint.

**Background** puts the car in a [location](#backgrounds) (`&background=<id>` in the address), and **Download image** saves the picture on screen as a PNG.

In a folder of car paint folders, the file list shows only the selected car's folder (and the uploads folder); press the folders button (**Show all car folders**) to see the rest.

An upload is only shown, unless you press **Save to server**. That keeps the file in `uploads/<car>/` inside the first `--root` folder (`--uploads` or `IRPAINT_UPLOADS` chooses another folder), where it is listed and reloaded like any other paint. An existing file is replaced only after you confirm. The **✕** beside a saved paint deletes it; files outside the uploads folder cannot be deleted from the page.

Only paint images under the `--root` and uploads folders (default root: the current folder) can be opened. The server listens on this machine only; `--host 0.0.0.0` exposes it to the network, without any login, so anyone who can reach it can see those paints, save and delete uploads, and use AI mode (see below).

### AI Assisted Creation

In a desktop-width browser, the web page can have an AI agent design a paint: describe it, attach concept art, and watch the car change as it works. Ask for changes in the chat; every build is kept as a version you can preview, restore or export (paint TGA, spec map TGA and `.mip`, previews, the design source, your first request, your uploaded images and the agent's notes). The bug button beside **Export** adds the whole chat, with its tool calls, as `conversation.jsonl.gz` for debugging; it includes folder paths on the server. The command line has no AI features.

- Add a provider's API key in the page, then pick a model that accepts images. Nothing is sent to a provider until you pick one. You pay your provider for what it uses.
- Optionally, pick an **Image model** under **Model setup** (for example through OpenRouter) and the agent can also generate and edit artwork with it. Your provider bills every image.
- To send a provider's requests somewhere else, such as a proxy or gateway, check **Override endpoint** and enter a host name (`llm.example.com`, `http://localhost:4000`) to keep the provider's own path, or to a full base URL (`https://llm.example.com/v1`) to replace it.
- A car's paint template is downloaded from iRacing when first used.
- The agent has no shell, but **the `design.ts` it writes runs as the user running irpaint**, so it can still do anything that user can, and irpaint has no login. Do not expose the port to anyone you do not trust. Text in concept art or web pages can also steer the agent; run it in Docker to limit what it can reach.
- The agent can search the web with [Tavily](https://tavily.com), which receives its queries. Searches work without a key at a limited rate; save a Tavily API key under **Model setup** (or set `TAVILY_API_KEY`) for more.
- The agent can fetch web pages and pictures from URLs, such as inspiration you link to. It can reach anything the machine running irpaint can, including your local network.
- The agent can set lettering in [Google Fonts](https://fonts.google.com) (downloaded when first used), edit images, trace artwork to SVG, compare images and put together a design collage; the chat offers these files to save.
- Projects, keys and settings are kept in the folder of the data file (`--ai-dir` or `IRPAINT_AI_DIR` changes it). Your own [pi skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) go in `skills/` there.

### MCP for external agents

Run `irpaint --mcp` and connect a Streamable HTTP client to the printed URL (default `http://127.0.0.1:3000/api/ai/mcp`). Add `--web` to serve the viewer on the same port. `--web` alone leaves MCP off. No model, API key or irpaint project is needed.

**Only allow trusted clients.** The server has no login. `build_paint` runs TypeScript with the server user's permissions. The workspace root limits tool paths, but it doesn't sandbox a design.

Start irpaint in the folder the agent works in, or set `IRPAINT_MCP_ROOT` to that folder. This is independent of the web viewer's `--root`. In Docker, mount the shared folder and set `IRPAINT_MCP_ROOT` to its path inside the container. Pass relative paths without symlinks. Output files replace existing files of the same name.

1. Read `irpaint://skills/livery-design`. Call `list_cars` for IDs and `describe_car` for measurements and template layers. The same data is available at `irpaint://cars` and `irpaint://cars/{car}`.
2. Write `design.ts` with your own file tools. Call `build_paint` with `{"car":"<car ID>","design":"design.ts","output":"build"}`. It returns previews and writes `car.tga`, `car_spec.tga`, `report.json` and `previews/` under `build/`. Use another output folder to keep the previous build.
3. Inspect any paint with `render_paint` or `ortho_view`. For example, call `render_paint` with `{"car":"<car ID>","paint":"build/car.tga","spec":"build/car_spec.tga","views":["front"],"output":"front.png"}`.

Artwork tools: `image_colors`, `diff_images`, `trace_image`, `edit_image`, `search_fonts`, `text_to_shapes` and `export_collage`. The agent manages its own files and history.

The server also offers `design_livery`, `refine_livery` and `review_livery` prompts and references under `irpaint://reference/` (`design-api`, `coordinates`, `spec-maps`, `cameras`).

### Backgrounds

Besides Paint Shop's backdrop, the car can stand in a service garage (`garage`), a hangar (`hangar`) or a warehouse (`warehouse`). The car keeps Paint Shop's lighting and reflections. The panoramas in `viewer/backgrounds/` are in Git LFS and built into the program. They are [Poly Haven](https://polyhaven.com)'s `autoshop_01`, `small_hangar_01` and `empty_warehouse_01`, released under CC0.

Each is projected onto a flat floor and upright walls. To add one, list it in `viewer/src/core/background.ts` with the outline of its clear floor, traced on the panorama scaled to 2048×1024, and import its file in `background-files.ts`.

### Docker

Each release publishes `ghcr.io/mcowger/iracingpainter` for x64 and arm64. It runs `irpaint --web`; `cars.irpack` and your paints are mounted from outside. The sample expects `cars.irpack` in `dist/` (from the release, or `git lfs pull`). Copy it, set the paint folder in it, and start it:

```sh
cp docker-compose.example.yml docker-compose.yml
docker compose up
```

`git lfs pull` fetches `cars.irpack`. The container runs as user 65532, so that user must be able to read the paint folder; otherwise set `user:` in the compose file.

Saved uploads are kept in the `/uploads` volume, and AI projects, templates and keys in the `/ai` volume.

To have the container download the data itself, mount a volume at `/data` instead of the file (in Compose, `- irpaint-data:/data`, with `irpaint-data:` under a top-level `volumes:`), then use the button on the page.

### Development

`bun run test`, `bun run typecheck`, `bun run lint` and `bun run format`, in `viewer/`, all use Bun's own tools. `src/core/render.ts` (software) and `src/web/gl.ts` (WebGL2) implement the same steps; change them together. After adding or rebuilding a car, run `bun run publish-cars "<commit message>"`. It runs `bun run cars`, commits and pushes the `captures` repository with `cars-full.irpack`, then commits `dist/cars.irpack` and the submodule here, and replaces `cars.irpack` in the latest release, so that installed programs are offered the new cars without a new release (`capture_tools/release_data.sh`; it refuses if the data format has changed since that release). `bun run cars` alone builds both files without committing. It bakes only cars that are new to a data file or whose model has changed, and carries the others over, even after the bake code changes. To bake them all again with new code, add `--force` to `bun run bake` or `bun run bake:full`, then pack. To drop a car, or after a change of data file format, delete the data files and run `bun run cars`; cars imported from processed zips have no captures, so import those zips again. `bun run dev` runs the web server from source and reloads it, and the open page, when the code changes. `bun install` adds a pre-commit hook that fixes lint and formatting in the staged files and requires them and the type check to pass.

### Releases

Pushing a `v*` tag runs [`release.yml`](.github/workflows/release.yml). It tests, builds the program for each platform with `viewer/release.sh`, pushes the Docker image, and publishes a release with the archives, `cars.irpack` and checksums. A tag with a hyphen, such as `v1.0.0-rc1`, makes a pre-release.

The capture program is released on its own: pushing a `capture-v*` tag runs [`capture.yml`](.github/workflows/capture.yml), which builds it, checks it and replaces the one in the [`capture` release](https://github.com/mcowger/iRacingPainter/releases/tag/capture).

## How it works

### How the base files were made

1. `irpaint-capture.exe` temporarily replaces the car's paint with a series of colored stripe patterns, plus plain white and plain black, and takes a screenshot of each from the same camera position.
2. The stripe colors at a screen pixel spell out which point of the paint file appears there. `bun run bake` decodes them into a map from screen pixels to paint coordinates.
3. The white and black screenshots record the Paint Shop's lighting, along with the parts a paint doesn't cover, such as glass and tires.

### What it enables

A `car_<id>.tga` can then be previewed with `irpaint render`, without iRacing. For the one livery compared with the Paint Shop's own render at a captured angle, the painted areas differed by about 3 levels out of 255 on average. `bun run mesh` turns the 50-view capture into a 3D model of the car, which is used to show a paint from any direction.

### What the published pack leaves out

`dist/cars.irpack` must not contain any captured pictures, so the bake averages all the views into textures on the car's surface, and draws each view's lighting from those. It fits a turned surface to each wheel, so that its views line up and keep the lettering and spokes sharp. The floor shadow of the captured angles is a mix of blurred shadows of the car's shape, weighted to match the captures. Paint lands in the same place, but highlights are softer, trim is blurrier, glass is a dark tint, and thin parts such as antennas are missing. In some views the 911's windscreen is missing too.

With the captures, `bun run cars` also builds `captures/cars-full.irpack`, with `bun run bake:full`, which keeps the pictures for the best quality. Do not publish that file outside the private captures repository.

The captures repository already has that file, and the viewer finds it there. Without a checkout, **Get detailed captures** on the web page, or `irpaint download --detailed`, fetches it beside `cars.irpack`, and the page later offers **Update detailed captures** when it differs. A car that only the detailed file has, such as one added since the last release, is listed too. Both need a GitHub login that can read the captures repository: `GH_TOKEN`, `GITHUB_TOKEN` or `gh auth login` on the server. With `--host 0.0.0.0`, anyone who can reach the page can make the server fetch the file and view it. The web page uses it by default; turn off **Detailed captures** under the car list for the regular data. The command line also uses it by default; `--no-detailed` or `--data` gives the regular data, and `--detailed` fails if the file is missing. The switch only appears when the file is present; `irpaint cars` also says whether it is. To keep the file elsewhere, set `IRPAINT_DETAILED_DATA`.

### Accuracy between captured angles

To test this, five views were left out of a trial model of each car, then predicted and compared with the Paint Shop's own render of one livery per car. These are average differences over the painted areas, out of 255, so lower is better:

| View left out | 963 | 911 | P217 |
|---|---|---|---|
| Front quarter, 23° up (`orbit4_06`) | 9.7 | 11.2 | 5.3 |
| Front, 51° up (`orbit2_02`) | 6.7 | 7.8 | 5.8 |
| Rear quarter, 51° up (`orbit2_05`) | 8.2 | 10.4 | 7.5 |
| Rear, 66° up (`orbit3_05`) | 9.5 | 9.5 | 11.3 |
| Low rear, 8° up (`orbit0_10`) | 13.5 | 15.7 | 28.0 |

The liveries differ, so compare the cars only roughly. Glass, tires and trim are less accurate, at about 14 to 28. These figures are for rendering from the captured pictures, not the published pack. The models in `captures/` use all 50 views.

### Known limits

- Some cars were captured with their owner's spec map in place, which tints their previews, with or without a spec map.
- Older captures can include a fixed car number and number panel. Glass and tires are the same on every paint.
- Edges can be slightly jagged, and wheel arches and windows are rough.
- Thin parts can be ragged or missing, such as the 911's wing supports and antennas and the P217's front splitter.
- The P217 is weakest from low behind, with ragged edges around the rear wing and deck.
- The 911 shows a pale gap at one edge of the windscreen from some front angles.

## Add a car

Have nothing covering Paint Shop on the iRacing PC, and leave its mouse and keyboard alone during step 1. The examples use the 911; use the car's paint folder name for the directories.

1. Capture the car on the iRacing PC, with `irpaint-capture.exe` from the [`capture` release](https://github.com/mcowger/iRacingPainter/releases/download/capture/irpaint-capture.exe) or `bun run compile:capture`. This takes about half an hour and 500 MB.

   ```powershell
   .\irpaint-capture.exe --car "Porsche 911 GT3 R (992)" --customer 123456
   ```

   Add `--reference <livery.tga>` to capture a real livery too, so previews can be compared with it. Use the same option if you have to resume. Copy `Documents\irpaint-captures\porsche992rgt3` from that PC to `captures/porsche992rgt3`.

2. Look through a few views in the output directory. The car should be visible, with no other window over it. Its ends may leave the frame in the higher views; that is expected.

3. Build the model, in `viewer/`. This takes about a minute and a half.

   ```sh
   bun run mesh ../captures/porsche992rgt3 --output ../captures/porsche992rgt3/mesh
   ```

   Check that it reports `posed 50 views`, with a mean error of about 0.2 px. The shadow overlap was 64% to 80% for the cars so far. A much lower value suggests bad captures: it was 43% when a window covered two views.

4. Run `bun run cars`, then preview a paint from a few angles with `irpaint render`, and compare with the `reference.png` files if you captured them.

5. Run `bun run publish-cars "feat: add <car>"` in `viewer/`. It adds the car to both data files of the [packaged viewer](#packaged-viewer-cli-and-web), commits and pushes the captures and model with `cars-full.irpack` in the `captures` repository, then commits `dist/cars.irpack` here.

6. Add the car to the table above, commit that, and push.

### Cars captured by others

Someone who owns a car can capture it on their own iRacing PC with `irpaint-capture.exe`, published in the [`capture` release](https://github.com/mcowger/iRacingPainter/releases/tag/capture). It is a single Windows x64 program with its OCR built in, so nothing has to be installed, and it needs no second machine. `bun run compile:capture` in `viewer/` builds it on any system. Send them [CAPTURE.md](CAPTURE.md), which has the steps from their side.

To accept either kind of zip, run this in `viewer/`:

```sh
bun run import "/path/to/irpaint-<car>-processed.zip"
```

- **Processed:** the car is added to `dist/cars.irpack` and `captures/cars-full.irpack`, which must both exist. Preview it with `irpaint render --car <car> --data ../dist/cars.irpack --no-detailed`, then continue from step 5 above.
- **Full:** it checks that the zip holds a complete capture, unpacks it into `captures/<paint folder>` and builds the model (step 3). Look through a few views (step 2) and continue from step 4. This replaces the car's processed data.

### If a capture goes wrong

- **It stopped partway:** run the same command again. Finished views are kept.
- **"the camera did not move":** a window is probably covering Paint Shop. Close it and run the same command again; the view before it is captured again too.
- **"did not show the new paint":** Paint Shop did not reload the paint within 30 seconds. Check that it is open and unobstructed, then run the same command again.
- **A window covers a finished view:** the script only notices windows that block a camera move. In the capture's `metadata.json`, delete that view's entry and every entry after it from `views`, then run the same command again.
- **"refusing: … .bak already exists":** an earlier run was cut off before it could restore your files. In `Documents/iRacing/paint/<paint folder>` on the iRacing PC, the `.bak` files hold your original paint or spec maps. Remove the `.bak` suffix from each, replacing the temporary files, then run the command again.

## Requirements

- `mise install` (Bun and `git-lfs`; see `mise.toml`)
- `git lfs install --local && git lfs pull` once per clone, to fetch `cars.irpack`

To capture cars, also a Windows PC with iRacing, with the requested car available in Paint Shop.

Do not commit `.env` or `.omp/mcp.json`.

## Capture UV stripe paints

```powershell
.\irpaint-capture.exe --car "Porsche 963 GTP" --customer 123456
```

Captures each view with white, black, and six stripe paints, swapping the paint file while Paint Shop stays open. [Add a car](#add-a-car) covers the whole process, including recovery.

The default is 50 views in five rings:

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
- If a frame goes blank or a view needs another attempt, look for `irpaint-<car>-debug-<timestamp>.zip` on your desktop. It contains the capture log and rejected pictures, which can include the whole Paint Shop window. Check the pictures before sharing the ZIP.
- Capture uses a uniform spec map. It captures the base paint without stamps, then repeats white and black with stamps alone and with stamps and driver names together. It restores the switches and your paint and spec files (`.tga` and `.mip`) afterward, including after errors.
- To restart an unfinished capture made before separate stamp layers, use `--output` with a new folder.

The output directory holds:

- `orbit<ring>_<view>/`: one folder per view, with `white.png`, `black.png`, `code0.png` … `code5.png`, and `reference.png` if requested. White, black and reference also have `-stamps.png` and `-name.png` versions.
- `white.tga`, `black.tga`, `code0.tga` … `code5.tga`: the paints that were shown
- `neutral.mip`: the uniform spec map used for every view
- `metadata.json`: the car, capture settings, and the finished views in order, each with its total drag from the default view

The processed zip includes `stamps.json` with the number match score and regions to review, and `stamps.png` with numbers in magenta and driver names in cyan. Check these before publishing.

To add angles for every car, append rings to `ORBITS` in `viewer/src/capture/orbits.ts`. Changing or reordering the existing ones would stop older captures from being extended.

## Check number reconstruction offline

From `viewer/`, run `bun src/capture/reconstruct.ts <new-output-folder> <trial-folder>...` to check paired Paint Shop screenshots. This experiment uses a different folder layout from production captures.

Each trial needs `orbit0_00/` and `orbit0_06/` at the usual side angles. Each view needs `black-00.png`, `black-10.png`, `white-00.png` and `white-10.png`. `00` means stamps off and `10` means stamps on. Leave names off and keep the camera fixed. Include either:

- `busy-00.png` and `busy-10.png` for a different paint to check the reconstruction, or
- `black-repeat.png` and `white-repeat.png` with stamps off again to check camera stability only.

For cars with roof numbers, put three overhead views with the same files in `roof/orbit0_00/`, `roof/orbit0_02/` and `roof/orbit0_04/`.

The command writes one numbered folder per successful input, in argument order starting at 0. Compare `on.png`, `off.png` and `mask.png` in each view. `report.json` lists the matches and any uncertain regions left in place. Exit 0 means no flags, 2 means review uncertain regions, and 1 means at least one input failed. A failure leaves no output for that input and the batch continues. The command never updates a car pack.
## Build a car mesh

```sh
cd viewer
bun run mesh ../captures/porsche963gtp --output ../captures/porsche963gtp/mesh
```

Runs locally on the CPU, without iRacing, using all cores (`--workers <count>` to limit them). Z is up, and the cameras orbit at a radius of 4.05 model units. Writes:

- `mesh.obj`: the painted bodywork, with texture coordinates that match the paint file. Surfaces seen by fewer than two views, or only at steep angles, are left as holes.
- `shell.obj`: a rougher closed shape of the whole car, including tires and glass
- `cameras.json`: the camera position of each captured view, the floor height and the shadow direction
- `outline_*.png` and `backdrop_*.png`: the car's outline in each view, and the scene without the car

## License

The code is under the [MIT License](LICENSE). It does not cover `dist/cars.irpack`, which is derived from iRacing's artwork. This project is not affiliated with iRacing.
