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

Each was captured from 50 angles. For any other car, see [Add a car](#add-a-car).

### What is where

| Path | Contents |
|---|---|
| `viewer/` | the command-line renderer and web viewer |
| `dist/cars.irpack` | the cars, in Git LFS, ready for the viewer. It holds no captured pictures: lighting and trim are averages of all 50 views, laid out on each car's surface |
| `capture_tools/` | Python scripts that capture cars, model them and build `cars.irpack` |
| `captures/` | a submodule holding the Paint Shop captures and the models made from them |

The captures are iRacing's artwork, so that submodule is a **private repository**. Everything in [Quick start](#quick-start) works without it. With access to it, run `git submodule update --init` (about 3.9 GB). In a `git worktree`, run `capture_tools/setup_worktree.sh` instead (Paseo does this itself): it shares the main checkout's captures rather than downloading them again. Without the captures, `preview.py`, `preview_angle.py` and `bake_pack.py` need cars you captured yourself, in the same layout: `captures/<paint folder>/`, with the model in its `mesh/` folder.

### Which script does what

These are in `capture_tools/`.

| Script | Purpose | Needs the iRacing PC |
|---|---|---|
| `preview_angle.py` | Preview a paint from any angle | no |
| `preview.py` | Preview a paint from one captured angle, more accurately | no |
| `bake_pack.py`, `bake_lighting.py`, `bake_wheels.py` | Package the cars for the [compiled CLI and web viewer](#packaged-viewer-cli-and-web) | no |
| `uv_capture.py` | Capture a car from 50 angles | yes |
| `build_mesh.py` | Turn those captures into a 3D model | no |
| `uv_patterns.py` | Stripe paint encoding and decoding, used by the scripts above | no |
| `spec_capture.py` | Capture a car under test spec maps | yes |
| `spec_fit.py` | Fit the viewer's spec map shading to those captures | no |
| `sweep_capture.py`, `markers.py`, `tire_masks.py` | Earlier marker-based captures for COLMAP; not needed for previews. `uv_capture.py` reuses the Paint Shop control code in `sweep_capture.py` | only `sweep_capture.py` |

## Packaged viewer: CLI and web

`cd viewer && bun install && bun run compile` makes `dist/irpaint`, which needs neither Python nor iRacing:

| Command | What it is |
|---|---|
| `irpaint render` and friends | command-line renderer (no GPU needed) |
| `irpaint --web` | web server with a live 3D preview (needs WebGL2 in the browser) |

Both read `dist/cars.irpack`. With the captures, `bun run cars` rebuilds it and `captures/cars-full.irpack`.

`irpaint download` puts `cars.irpack` in `%LOCALAPPDATA%\irpaint` on Windows, and in `$XDG_DATA_HOME/irpaint` (default `~/.local/share/irpaint`) on macOS and Linux. The program looks there first, then beside itself; `--data` or `IRPAINT_DATA` points elsewhere. A released program gets the file from its own release, and one built from source gets the latest. `IRPAINT_DATA_URL` downloads from somewhere else.

The web page shows **Update car data** when the file differs from the latest release's (going by its `SHA256SUMS`), and the server can write both the file and its folder. A newer file in a format the program cannot read is refused, and the old one kept.

### Command line

```sh
dist/irpaint download
dist/irpaint cars
dist/irpaint views --car 963
dist/irpaint render car_123456.tga --car 963 --sheet --output sheet.png
dist/irpaint render livery.png --car p217 --view front-right --view rear-left-mid --output shot.png
dist/irpaint render livery.png --car 911 --azimuth 30 --elevation 20 --output angle.jpg
dist/irpaint render livery.png --car 911 --background hangar --output hangar.jpg
```

- Paints can be TGA, PNG, JPEG, WebP, BMP, TIFF or GIF. `--car` can be left out if the paint sits in a folder named after the car, as in iRacing's `paint` directory.
- **Golden angles** (`--view`) are the captured camera positions. Presets are `front`, `front-right`, `right` and so on around the car, each also with `-mid` and `-high`, plus `top` and `default`. A preset is the nearest captured view, so `front` can be some degrees off dead ahead; `irpaint views` lists the real angles.
- **Free angles** (`--azimuth`, `--elevation`) are interpolated, like `preview_angle.py`.
- `--sheet` puts several views in one image. `--json` gives machine-readable results and errors. Usage errors exit with 2, other errors with 1.
- `--background garage`, `hangar` or `warehouse` puts the car in a [location](#backgrounds).

### Spec maps

To see a paint with a spec map, give its TGA to `irpaint render --spec`, or in the web viewer open a `car_spec.tga` or `car_spec_<customer>.tga` as you would a paint: pick it from the file list (it is reloaded when saved, and `&spec=<path>` links to it), or upload or drop it, and save it to the server. The TGA must be 1024 or 2048 pixels square: red is metallic, green roughness, blue clear coat and alpha the specular mask ([iRacing's description](https://www.iracing.com/custom-paint-textures/)).

```sh
dist/irpaint render car_123456.tga --car 911 --spec car_spec_123456.tga --output shiny.png
```

The effect is an approximation, fitted to Paint Shop's renders of the 911 under uniform spec maps (`spec_capture.py`, then `spec_fit.py`). On a camera angle left out of the fit it was off by about 2 levels out of 255, and about 6 on spec values left out, mostly half-metallic ones. It cannot show sharp reflections of the surroundings in mirror-like finishes. Without a spec map, previews are unchanged.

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
- To send a provider's requests somewhere else, such as a proxy or gateway, check **Override endpoint** and enter a host name (`llm.example.com`, `http://localhost:4000`) to keep the provider's own path, or to a full base URL (`https://llm.example.com/v1`) to replace it.
- A car's paint template is downloaded from iRacing when first used.
- The agent has no shell, but **the `design.ts` it writes runs as the user running irpaint**, so it can still do anything that user can, and irpaint has no login. Do not expose the port to anyone you do not trust. Text in concept art or web pages can also steer the agent; run it in Docker to limit what it can reach.
- The agent can set lettering in [Google Fonts](https://fonts.google.com) (downloaded when first used), edit images, trace artwork to SVG, compare images and put together a design collage; the chat offers these files to save.
- Projects, keys and settings are kept in the folder of the data file (`--ai-dir` or `IRPAINT_AI_DIR` changes it). Your own [pi skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) go in `skills/` there.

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

`bun run test`, `bun run typecheck`, `bun run lint` and `bun run format`, in `viewer/`, all use Bun's own tools. `src/core/render.ts` (software) and `src/web/gl.ts` (WebGL2) implement the same steps as `preview_angle.py`; change them together. After adding or rebuilding a car, run `bun run publish-cars "<commit message>"`. It runs `bun run cars`, commits and pushes the `captures` repository with `cars-full.irpack`, then commits `dist/cars.irpack` and the submodule here. `bun run cars` alone builds both files without committing. It bakes only cars whose captures, model, bake code or options changed since they were last baked; add `--force` to `bun run bake` or `bun run bake:full`, then pack, to bake them all again. `bun run dev` runs the web server from source and reloads it, and the open page, when the code changes. `bun install` adds a pre-commit hook that fixes lint and formatting in the staged files and requires them and the type check to pass.

### Releases

Pushing a `v*` tag runs [`release.yml`](.github/workflows/release.yml). It tests, builds the program for each platform with `viewer/release.sh`, pushes the Docker image, and publishes a release with the archives, `irpaint-capture.exe`, `cars.irpack` and checksums. A tag with a hyphen, such as `v1.0.0-rc1`, makes a pre-release.

## How it works

### How the base files were made

1. `uv_capture.py` temporarily replaces the car's paint with a series of colored stripe patterns, plus plain white and plain black, and takes a screenshot of each from the same camera position.
2. The stripe colors at a screen pixel spell out which point of the paint file appears there. `uv_patterns.py` decodes them into a map from screen pixels to paint coordinates.
3. The white and black screenshots record the Paint Shop's lighting, along with the parts a paint doesn't cover, such as glass and tires.

### What it enables

`preview.py` combines those files with any paint for the same car and writes a preview image in a few seconds. For the one livery compared with the Paint Shop's own render, the painted areas differed by about 3 levels out of 255 on average.

`preview.py` can show any of the captured camera angles, but nothing in between. `build_mesh.py` turns the 50-view capture into a 3D model of the car, and `preview_angle.py` uses it to show a paint from any direction.

### What the published pack leaves out

`preview.py` and `preview_angle.py` use the captured pictures. `dist/cars.irpack` must not contain any, so `bake_lighting.py` averages all the views into textures on the car's surface, and draws each view's lighting from those. `bake_wheels.py` fits a turned surface to each wheel, so that its views line up and keep the lettering and spokes sharp. The floor shadow of the captured angles is a mix of blurred shadows of the car's shape, weighted to match the captures. Paint lands in the same place, but highlights are softer, trim is blurrier, glass is a dark tint, and thin parts such as antennas are missing. In some views the 911's windscreen is missing too.

With the captures, `bun run cars` also builds `captures/cars-full.irpack`, with `bake_pack.py --screenshots`, which keeps the pictures for the best quality. Do not publish that file outside the private captures repository.

The captures repository already has that file, and the viewer finds it there. Without a checkout, **Get detailed captures** on the web page, or `irpaint download --detailed`, fetches it beside `cars.irpack`, and the page later offers **Update detailed captures** when it differs. Both need a GitHub login that can read the captures repository: `GH_TOKEN`, `GITHUB_TOKEN` or `gh auth login` on the server. With `--host 0.0.0.0`, anyone who can reach the page can make the server fetch the file and view it. The web page uses it by default; turn off **Detailed captures** under the car list for the regular data. The command line also uses it by default; `--no-detailed` or `--data` gives the regular data, and `--detailed` fails if the file is missing. The switch only appears when the file is present; `irpaint cars` also says whether it is. To keep the file elsewhere, set `IRPAINT_DETAILED_DATA`.

### Accuracy between captured angles

To test this, five views were left out of a trial model of each car, then predicted and compared with the Paint Shop's own render of one livery per car. These are average differences over the painted areas, out of 255, so lower is better:

| View left out | 963 | 911 | P217 |
|---|---|---|---|
| Front quarter, 23° up (`orbit4_06`) | 9.7 | 11.2 | 5.3 |
| Front, 51° up (`orbit2_02`) | 6.7 | 7.8 | 5.8 |
| Rear quarter, 51° up (`orbit2_05`) | 8.2 | 10.4 | 7.5 |
| Rear, 66° up (`orbit3_05`) | 9.5 | 9.5 | 11.3 |
| Low rear, 8° up (`orbit0_10`) | 13.5 | 15.7 | 28.0 |

The liveries differ, so compare the cars only roughly. Glass, tires and trim are less accurate, at about 14 to 28. These figures are for `preview_angle.py`, not the published pack. The models in `captures/` use all 50 views.

### Known limits

- The Python previews do not apply spec maps. Some cars were captured with their owner's spec map in place, which tints their previews, with or without a spec map.
- The car number, its panel, glass and tires come from the captures, so they are the same on every paint.
- Edges are slightly jagged in `preview_angle.py`, and wheel arches and windows are rough.
- Thin parts can be ragged or missing, such as the 911's wing supports and antennas and the P217's front splitter.
- The P217 is weakest from low behind, with ragged edges around the rear wing and deck.
- The 911 shows a pale gap at one edge of the windscreen from some front angles.

## Add a car

The iRacing PC must be awake and unlocked, with nothing covering Paint Shop. Leave its mouse and keyboard alone during step 1. The examples use the 911; use the car's paint folder name for the directories.

1. Capture the car. This takes about half an hour and 500 MB.

   ```sh
   uv run --no-project --with-requirements capture_tools/requirements.txt --env-file .env python capture_tools/uv_capture.py \
     --car "Porsche 911 GT3 R (992)" --customer 123456 --output captures/porsche992rgt3
   ```

   Add `--reference <livery.tga>` to capture a real livery too, so previews can be compared with it. Use the same option if you have to resume.

2. Look through a few views in the output directory. The car should be visible, with no other window over it. Its ends may leave the frame in the higher views; that is expected.

3. Build the model. This takes about two minutes.

   ```sh
   uv run --no-project --with-requirements capture_tools/requirements.txt python capture_tools/build_mesh.py \
     captures/porsche992rgt3 --output captures/porsche992rgt3/mesh
   ```

   Check that it reports `posed 50 views`, with a mean error of about 0.2 px. The shadow overlap was 64% to 80% for the cars so far. A much lower value suggests bad captures: it was 43% when a window covered two views.

4. Preview a paint from a few angles, and compare with the `reference.png` files if you captured them.

5. Run `bun run publish-cars "feat: add <car>"` in `viewer/`. It adds the car to both data files of the [packaged viewer](#packaged-viewer-cli-and-web), commits and pushes the captures and model with `cars-full.irpack` in the `captures` repository, then commits `dist/cars.irpack` and the submodule here.

6. Add the car to the table above, commit that, and push.

### Cars captured by others

Someone who owns a car can capture it on their own iRacing PC with `irpaint-capture.exe`, attached to each [release](https://github.com/mcowger/iRacingPainter/releases) and built by the [`capture`](.github/workflows/capture.yml) workflow. It is a single Windows x64 program with its OCR built in, so nothing has to be installed, and it needs no second machine, `.env`, VNC or SSH. Its source is [`viewer/src/capture`](viewer/src/capture); `bun run compile:capture` in `viewer/` builds it on any system. Instructions to send them:

1. Use a main screen of at least 1920×1080 with Windows display scaling at 100%.
2. Start the iRacing UI, on its main page.
3. Run `irpaint-capture.exe`. Enter your customer ID, then part of the car's name, and pick the car from the matches. The program moves and resizes the iRacing window to 1920×1032 at the top left, and checks that Paint Shop offers the car before touching any paint.
4. Press Enter, then leave the mouse and keyboard alone for up to half an hour. Ctrl+Alt+Q stops it, and running it again continues. Your own paint is set aside and restored.
5. Upload `irpaint-<car>.zip` from your Desktop. It holds screenshots of the Paint Shop, which may show your name and car number.

The program is not signed, so Windows SmartScreen asks for confirmation.

To accept a zip, unpack it into `captures/`, then continue from step 2 above.

### If a capture goes wrong

- **It stopped partway:** run the same command again. Finished views are kept.
- **"the camera did not move":** a window is probably covering Paint Shop. Close it and run the same command again; the view before it is captured again too.
- **"did not show the new paint":** Paint Shop did not reload the paint within 30 seconds. Check that it is open and unobstructed, then run the same command again.
- **A window covers a finished view:** the script only notices windows that block a camera move. In the capture's `metadata.json`, delete that view's entry and every entry after it from `views`, then run the same command again.
- **"refusing: … .bak already exists":** an earlier run was cut off before it could restore your paint. In `Documents/iRacing/paint/<paint folder>` on the iRacing PC, `car_<customer>.tga.bak` is your original. Rename it back to `car_<customer>.tga`, replacing the stripe paint, and run the command again.

## Fixed-camera sweeps

Fixed-camera capture for iRacing Paint Shop using a coded-target calibration paint. The capture paint contains a 16×16 grid of unique circular ring targets, alternating black/white scale bars, and non-coded dots. `sweep_capture.py` uploads the paint, selects the requested car, resets Paint Shop to its default view, and captures a vertical and a horizontal pointer-drag sweep. `tire_masks.py` then masks the tires for COLMAP.

## Requirements

- `mise install` (Python, `uv`, Bun, `tesseract`, and `git-lfs`; see `mise.toml`)
- `git lfs install --local && git lfs pull` once per clone, to fetch `cars.irpack`

To capture cars, also:

- a Windows PC with iRacing, OpenSSH server and a VNC server, with the iRacing window moved to the top left and sized to 1920×1032 before capturing; the scripts click at fixed positions in it
- `ssh` and `scp` on PATH, with key login to that PC
- Python packages from `capture_tools/requirements.txt` (`Pillow`, `vncdotool==2.0.0`, `numpy`, `opencv-python-headless`, `pycolmap`, `scikit-image`, `scipy`)
- `.env`, copied from `.env.example`, with that PC's SSH name, VNC address and VNC password
- The iRacing PC awake and unlocked, with the requested car available in Paint Shop

Do not commit `.env` or `.omp/mcp.json`.

## Capture a sweep

Run from the repository root:

```sh
uv run --no-project --with-requirements capture_tools/requirements.txt --env-file .env python capture_tools/sweep_capture.py \
  --car "BMW M4 GT3 EVO" --customer 123456 --output capture-output
```

Defaults:

- car: `Acura ARX-06 GTP`
- viewport crop: `42 186 1416 508` (x y width height, screen pixels, with the window at the top left and 1920×1032)
- calibration texture: `2048×2048`
- `3` wheel-down zoom ticks before each sweep for framing margin
- vertical sweep: one `60` px drag right, then `18` drags down of `10` px (`--v-offset-px`, `--v-steps`, `--v-step-px`)
- horizontal sweep: `40` drags left of `22` px, about 354° at the measured 8.8° per drag (`--h-steps`, `--h-step-px`)
- output files: `v00_default.png`, `v00_right_px60.png`, `v01_down_px10.png` … `v18_down_px180.png`, then a reset `h00_default.png`, then `h01_left_px22.png` … `h40_left_px880.png`

### Choosing the car

`--car` accepts either the car's display name in Paint Shop (for example `"BMW M4 GT3 EVO"`) or its paint folder name (for example `bmwm4gt3`). Matching is case-insensitive, with unique substring matching. The list in `car_paths.json` comes from the car catalog the iRacing UI caches; add new or renamed cars there, or override the folder with `--paint-dir <folder>`.

The script resolves the paint folder first, then uploads `target_paint.tga` to `Documents/iRacing/paint/<paint folder>/car_<customer>.tga`. It creates the paint folder if missing and removes it at the end if it is still empty. The upload happens before Paint Shop is opened, because enabling Show Custom Paint needs the file present.

After reopening Paint Shop to reset the camera, the script:

1. OCRs the current car name and skips selection if it already matches.
2. Clicks **Select New Car**.
3. Clicks the clear-text **X** position inside the search field (this also focuses the search even when empty).
4. Types the car display name and waits 2 seconds.
5. OCRs the first result and requires it to match the requested car before clicking it.
6. Verifies the selected car name again, then ensures **Show Custom Paint** is enabled.

The script writes the generated paint and metadata to the output directory too:

- `target_paint.tga` — RGB RLE coded-target paint
- `target_metadata.json` — marker IDs, centers, radii, scale bars, and dot locations
- `metadata.json` — resolved car name and paint folder, capture options, cumulative drag offsets, paint metadata, and reset-image difference

An existing personal paint at `Documents/iRacing/paint/<paint folder>/car_<customer>.tga` is renamed to `car_<customer>.tga.bak` during the sweep, then restored and checked by hash, including after errors. If a `.bak` is already there (for example, after a power loss mid-run), the script stops so you can restore it by hand. It also refuses an output directory that already contains PNG captures. On exit it disables Show Custom Paint, reopens Paint Shop, removes the temporary paint only if its hash still matches, and removes any empty paint folder it created.

### Current framing notes

Measured on the Acura ARX-06 at 5120×1440 with 3 zoom-out ticks and no rightward drag before the vertical sweep:

- Horizontal `40`–`320` px left sweep: all frames fit inside the crop.
- Vertical sweep with 3 zoom-out ticks: `0`, `40`, and `80` px fit; `120` px and beyond clip the top edge. The camera reaches its overhead stop at about `200` px, so later vertical frames repeat that view.
- Reopening Paint Shop resets the camera; the reset difference was `0.41` RGB levels.
- More zoom-out is needed before the overhead view is fully unclipped. Adjust `--zoom-out`, `--v-offset-px`, or the step options for a different car, viewport, or zoom.

## Capture UV stripe paints

```sh
uv run --no-project --with-requirements capture_tools/requirements.txt --env-file .env python capture_tools/uv_capture.py \
  --car "Porsche 963 GTP" --customer 123456 --output captures/porsche963gtp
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

- `--car` works as for a [sweep](#choosing-the-car). `--customer` is the iRacing customer ID in the paint's file name; it is required.
- If the output directory already has captures, the views in it are kept and only the missing ones are added. It must hold the same car, captured with the same settings and rings.
- `--reference <livery.tga>` also captures a real livery for comparison.
- `--orbit DOWN_PX VIEWS LEFT_PX` replaces the default rings, and can be repeated. For just the default view, use `--orbit 0 1 1`.
- An existing personal paint is set aside and restored as for a sweep.

The output directory holds:

- `orbit<ring>_<view>/`: one folder per view, with `white.png`, `black.png`, `code0.png` … `code5.png`, and `reference.png` if requested. Any of these folders can be passed to `preview.py --captures`.
- `white.tga`, `black.tga`, `code0.tga` … `code5.tga`: the paints that were shown
- `metadata.json`: the car, capture settings, and the finished views in order, each with its total drag from the default view

To add angles for every car, append rings to `DEFAULT_ORBITS` in `uv_capture.py`. Changing or reordering the existing ones would stop older captures from being extended.

## Preview a livery

```sh
uv run --no-project --with-requirements capture_tools/requirements.txt python capture_tools/preview.py \
  car_123456.tga --captures captures/porsche963gtp/orbit0_00 --output preview.png
```

Renders the livery from the captured angle without connecting to the iRacing PC. Glass, tires, and the car number come from the white capture. Custom spec maps (`car_spec_*.mip`) are not applied.

## Build a car mesh

```sh
uv run --no-project --with-requirements capture_tools/requirements.txt python capture_tools/build_mesh.py \
  captures/porsche963gtp --output captures/porsche963gtp/mesh
```

Runs locally on the CPU, without iRacing, in about two minutes on 16 cores. Z is up; the scale is arbitrary. Writes:

- `mesh.obj`: the painted bodywork, with texture coordinates that match the paint file. Surfaces seen by fewer than two views, or only at steep angles, are left as holes.
- `shell.obj`: a rougher closed shape of the whole car, including tires and glass
- `cameras.json`: the camera position of each captured view, the floor height and the shadow direction
- `outline_*.png` and `backdrop_*.png`: the car's outline in each view, and the scene without the car

## Preview from any angle

```sh
uv run --no-project --with-requirements capture_tools/requirements.txt python capture_tools/preview_angle.py \
  car_123456.tga --model captures/porsche963gtp/mesh --captures captures/porsche963gtp \
  --azimuth 45 --elevation 15 --output preview.png
```

`--azimuth` goes around the car: 0 is the front, 90 its right side, 180 the rear. `--elevation` is 0 to 80 degrees above the horizon. Lighting, glass and tires come from the nearest captured views, so they are approximate in between, and most approximate above about 66 degrees, the highest captured view. Use `preview.py` when a captured angle will do; it is more accurate.

## Mask tires

```sh
uv run --no-project --with-requirements capture_tools/requirements.txt python capture_tools/tire_masks.py \
  capture-output --output /tmp/masks --preview /tmp/mask-previews
```

Pass the mask directory to COLMAP as `ImageReader.mask_path`. Tires are found by their yellow and violet sidewall lettering, so views without visible lettering are left unmasked. Check the previews when using a different car.

## Marker paint only

Generate the calibration TGA without connecting to the iRacing PC:

```sh
python capture_tools/markers.py --size 2048 2048 \
  --output /tmp/target_paint.tga --metadata /tmp/target_metadata.json
```

`markers.py` encodes 256 unique marker IDs in 8-bit annular sectors with an orientation gap. The target pattern is binary black/white so it remains usable under iRacing shading and lighting.

## License

The code is under the [MIT License](LICENSE). It does not cover `dist/cars.irpack`, which is derived from iRacing's artwork. This project is not affiliated with iRacing.
