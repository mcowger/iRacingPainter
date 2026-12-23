#!/usr/bin/env python3
"""Extract the data needed to render each car, for viewer/pack.ts to package.

Geometry comes from the mesh and shell. Each captured view is reduced to the paint
coordinates of its pixels, the car's outline and its lighting, which preview.py needs
for that angle and preview_angle.py projects onto the geometry. The lighting is drawn
from averages of all the views, unless --screenshots keeps the captured pictures.

A car is skipped if its staged output was finished from the same captures, model,
bake code and options; --force bakes it anyway.
"""
import argparse
import hashlib
import json
import shutil
import sys
from concurrent.futures import ProcessPoolExecutor
from functools import partial
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from bake_lighting import WORKERS, LightingBaker
from preview import load_rgb
from preview_angle import CarModel, load_obj
from uv_patterns import BLACK, WHITE, decode, paint_names, smooth

UV_STEPS = 4096  # half a texel on a 2048 paint
NO_PAINT = 65535
MODEL = "mesh"  # subdirectory of a car's captures that holds build_mesh.py's output
WEBP = {"quality": 92, "method": 6}
STAMP = "bake.stamp"  # in a car's staged directory once it is complete


def bake_view(captures: Path, model_dir: Path, golden: Path, lighting: LightingBaker | None, name: str) -> None:
    images = {paint: load_rgb(captures / name / f"{paint}.png") for paint in paint_names()}
    coordinates, valid = decode(images)
    coordinates = smooth(coordinates, valid)
    if lighting:
        images = lighting.draw(name, coordinates.astype(np.float32), valid)
    rows, columns = np.flatnonzero(valid.any(axis=1)), np.flatnonzero(valid.any(axis=0))
    top, bottom, left, right = rows[0], rows[-1] + 1, columns[0], columns[-1] + 1
    crop = np.s_[top:bottom, left:right]
    quantized = np.clip(coordinates[crop] * UV_STEPS, 0, UV_STEPS - 1).astype(np.uint16)
    quantized[~valid[crop]] = NO_PAINT
    quantized.tofile(golden / f"{name}.uv")
    (golden / f"{name}.json").write_text(json.dumps(
        {"x": int(left), "y": int(top), "width": int(right - left), "height": int(bottom - top)}))
    Image.fromarray(images[WHITE]).save(golden / f"{name}.white.webp", **WEBP)
    Image.fromarray(images[BLACK][crop]).save(golden / f"{name}.black.webp", **WEBP)
    with Image.open(model_dir / f"outline_{name}.png") as image:
        outline = cv2.erode(np.array(image).astype(np.uint8), np.ones((3, 3), np.uint8))
    Image.fromarray(outline * 255).save(golden / f"{name}.outline.png", optimize=True)


def code_digest() -> str:
    """Hash this script and the modules beside it that it has imported."""
    here = Path(__file__).resolve().parent
    sources = {Path(file).resolve() for module in list(sys.modules.values())
               if (file := getattr(module, "__file__", None))}
    digest = hashlib.sha256()
    for path in sorted(source for source in sources if source.parent == here):
        digest.update(f"{path.name}\0".encode())
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def signature(captures: Path, code: str, screenshots: bool) -> str:
    """Identify everything a car's staged output is made from; inputs by size and modification time."""
    model_dir = captures / MODEL
    views = json.loads((model_dir / "cameras.json").read_text())["views"]
    inputs = [captures / "metadata.json", *sorted(model_dir.iterdir()),
              *(captures / name / f"{paint}.png" for name in views for paint in paint_names())]
    digest = hashlib.sha256(f"{code}\0{screenshots}".encode())
    for path in inputs:
        status = path.stat()
        digest.update(f"\0{path.relative_to(captures)}\0{status.st_size}\0{status.st_mtime_ns}".encode())
    return digest.hexdigest()


def bake(captures: Path, output: Path, screenshots: bool) -> None:
    model_dir = captures / MODEL
    info = json.loads((model_dir / "cameras.json").read_text())
    golden = output / "golden"
    golden.mkdir(parents=True, exist_ok=True)
    lighting = None if screenshots else LightingBaker(CarModel(model_dir, captures))
    if lighting:
        lighting.fit()
    with ProcessPoolExecutor(WORKERS) as pool:
        list(pool.map(partial(bake_view, captures, model_dir, golden, lighting), info["views"]))
    for part in ("mesh", "shell"):
        vertices, faces, uv = load_obj(model_dir / f"{part}.obj")
        vertices.astype(np.float32).tofile(output / f"{part}.position")
        faces.astype(np.uint32).tofile(output / f"{part}.index")
        if uv is not None:
            np.round(np.clip(uv, 0, 1) * 65535).astype(np.uint16).tofile(output / f"{part}.uv")
    for orbit in sorted({name.split("_")[0] for name in info["views"]}):
        Image.fromarray(load_rgb(model_dir / f"backdrop_{orbit}.png")).save(
            output / f"backdrop_{orbit}.webp", **WEBP)
    metadata = json.loads((captures / "metadata.json").read_text())
    (output / "car.json").write_text(json.dumps(
        {**info, "id": metadata["paint_dir"], "name": metadata["car"], "screenshots": screenshots}))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path, help="staging directory; one subdirectory is written per car")
    parser.add_argument("--captures", type=Path, default=Path(__file__).parent.parent / "captures",
                        help="directory with one subdirectory per car")
    parser.add_argument("--screenshots", action="store_true",
                        help="keep the captured white and black pictures; do not publish the result")
    parser.add_argument("--force", action="store_true", help="bake every car, even if its staged output is current")
    args = parser.parse_args()
    cars = [path.parents[1] for path in sorted(args.captures.glob(f"*/{MODEL}/cameras.json"))]
    if not cars:
        parser.error(f"no cars with a model in {args.captures}; is the captures submodule checked out?")
    names = {captures.name for captures in cars}
    for staged in args.output.glob("*"):
        # Only directories this script wrote, in case the output is not a staging directory.
        if staged.name not in names and ((staged / "car.json").is_file() or (staged / "golden").is_dir()):
            print(f"removing {staged.name}", flush=True)
            shutil.rmtree(staged)
    code = code_digest()
    for captures in cars:
        output = args.output / captures.name
        stamp = output / STAMP
        current = signature(captures, code, args.screenshots)
        if not args.force and stamp.is_file() and stamp.read_text() == current:
            print(f"skipping {captures.name}: up to date", flush=True)
            continue
        print(f"baking {captures.name}", flush=True)
        if output.exists():
            stamp.unlink(missing_ok=True)  # first, so a partly removed directory is not current
            shutil.rmtree(output)
        bake(captures, output, args.screenshots)
        stamp.write_text(current)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
