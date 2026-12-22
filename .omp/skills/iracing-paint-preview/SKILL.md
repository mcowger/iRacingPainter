---
name: iracing-paint-preview
description: Capture fixed iRacing Paint Shop camera sweeps on the iRacing PC using coded-target calibration paint.
---

# iRacing paint capture

Run commands from the repository root. Do not start live capture unless the user asks for a capture; `markers.py` can run offline.

## Coded-target sweep

`sweep_capture.py` generates a binary coded-target paint with `markers.py`, uploads it temporarily, selects the requested car, resets Paint Shop, and captures fixed pointer-drag sweeps.

```sh
uv run --no-project --with-requirements capture_tools/requirements.txt --env-file .env python capture_tools/sweep_capture.py \
  --car "BMW M4 GT3 EVO" --customer 123456 --output capture-output
```

Prerequisites:

- `.env` defines `VNCDOTOOL_PASSWORD`; never print or pass it on the command line.
- `mise install` provides Python, `uv`, and `tesseract`; `capture_tools/requirements.txt` provides `Pillow` and `vncdotool==2.0.0`.
- `ssh` and `scp` are available, and `.env` sets `IRACING_SSH_HOST` and `IRACING_VNC_HOST`.
- The iRacing PC is awake and unlocked, and the requested car is available in Paint Shop.
- The target `Documents/iRacing/paint/<paint folder>/car_<customer>.tga` does not already exist. The script refuses to overwrite personal paints.
- The output directory has no existing PNG captures.

`--car` takes a Paint Shop display name or paint folder from `capture_tools/car_paths.json` (case-insensitive; unique substring allowed). Use `--paint-dir <folder>` to override the folder for a car missing from the mapping. The script creates a missing paint folder for the upload and removes it afterward if empty.

The script writes `target_paint.tga`, `target_metadata.json`, `metadata.json`, and PNGs for the default view, each vertical step, a reset default, and each horizontal left step. It uses `--zoom-out 3` wheel ticks before each sweep, crop `45 215 1900 735`, and defaults to `Acura ARX-06 GTP`.

Car selection runs after uploading the paint and reopening Paint Shop:

1. OCR the sidebar car name; skip selection if already selected.
2. Click `Select New Car`.
3. Click the clear-text `X` position inside the search input (focuses the input even when empty).
4. Type the display name and wait 2 seconds.
5. OCR the first result and require a match before clicking it.
6. Re-OCR the selected car name and ensure Show Custom Paint is enabled.

On exit the script disables Show Custom Paint, removes the temporary personal paint only if its hash still matches the file it wrote, removes an empty paint folder it created, and reopens Paint Shop. If a capture fails, inspect the saved frames and verify the temporary paint was removed before retrying.

Measured framing at 5120×1440:

- Horizontal sweep `40`–`320` px is unclipped.
- Vertical sweep is unclipped through `80` px with 3 zoom ticks; `120` px and later clip the top edge. The camera reaches its overhead stop around `200` px.
- Reopening Paint Shop restores the default camera (`0.41` RGB reset difference).
- Increase `--zoom-out` if the overhead view must fit completely; verify the new framing visually before relying on it.

`markers.py` alone can generate the calibration paint offline:

```sh
python capture_tools/markers.py --size 2048 2048 \
  --output /tmp/target_paint.tga --metadata /tmp/target_metadata.json
```
