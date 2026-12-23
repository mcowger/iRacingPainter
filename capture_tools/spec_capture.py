#!/usr/bin/env python3
"""Capture Paint Shop under uniform spec maps, to calibrate the viewer's spec map shading.

Each shot is <view>/<metallic>_<roughness>_<clearcoat>_<mask>-<paint>.png. The views are
those of uv_capture.py, so an existing capture of the car gives the same pixels without a
spec map of yours. Use a car that has none.
"""
import argparse
import subprocess
import time
from pathlib import Path

from PIL import Image

from sweep_capture import DEFAULT_REGION, drag, paint_shop, resolve_car, save_view, temporary_paint
from uv_capture import DEFAULT_ORBITS, plan_views, save_when_reloaded

PAINTS = {"white": (255, 255, 255), "black": (0, 0, 0), "red": (200, 30, 30)}
VIEWS = ["orbit0_00", "orbit0_04", "orbit0_08", "orbit1_02"]
SPECS = [
    *((m, r, c, 255) for m in (0, 255) for r in (0, 64, 128, 255) for c in (0, 16, 255)),
    (128, 0, 0, 255), (128, 128, 0, 255),
    (0, 128, 64, 255), (0, 128, 128, 255),
    (0, 64, 16, 0), (0, 64, 16, 128), (255, 64, 16, 128),
]
# (255, 64, 16, 0) is left out: metal without a specular mask is black under every paint,
# so Paint Shop shows no change to wait for.
SPEC_RELOAD = 5  # seconds for Paint Shop to show a new spec map
ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--car", required=True)
    parser.add_argument("--customer", type=int, required=True)
    parser.add_argument("--output", type=Path, required=True, help="shots already there are kept")
    args = parser.parse_args()
    display_name, paint_dir = resolve_car(args.car)
    args.output.mkdir(parents=True, exist_ok=True)

    paints, specs = {}, {}
    for name, color in PAINTS.items():
        paints[name] = args.output / f"{name}.tga"
        Image.new("RGB", (2048, 2048), color).save(paints[name], compression="tga_rle")
    for values in SPECS:
        name = "_".join(map(str, values))
        tga = args.output / f"{name}.tga"
        Image.new("RGBA", (1024, 1024), values).save(tga)
        specs[name] = tga.with_suffix(".mip")
        subprocess.run(
            ["bun", str(ROOT / "viewer/src/cli/main.ts"), "spec2mip", str(tga)],
            check=True, stdout=subprocess.DEVNULL)

    plan = plan_views(DEFAULT_ORBITS)
    with temporary_paint(paints["red"], paint_dir, args.customer) as install:
        with temporary_paint(specs[next(iter(specs))], paint_dir, args.customer,
                             name="car_spec_{}.mip") as install_spec:
            with paint_shop(display_name, DEFAULT_REGION, 3, args.output / ".toggle-check.png") as client:
                for record, dx, dy in plan:
                    drag(client, DEFAULT_REGION, dx, dy)
                    if record["view"] not in VIEWS:
                        continue
                    view = args.output / record["view"]
                    view.mkdir(exist_ok=True)
                    shown = view / ".shown.png"
                    for spec_name, spec in specs.items():
                        shots = {p: view / f"{spec_name}-{p}.png" for p in paints}
                        if all(s.exists() for s in shots.values()):
                            continue
                        install_spec(spec)
                        time.sleep(SPEC_RELOAD)
                        save_view(client, DEFAULT_REGION, shown)
                        previous = shown
                        # Red is on screen after the previous spec map, so white comes first.
                        for name, path in shots.items():
                            install(paints[name])
                            partial = view / ".partial.png"
                            save_when_reloaded(client, DEFAULT_REGION, previous, partial)
                            partial.replace(path)
                            previous = path
                        print(f"captured {view.name} {spec_name}", flush=True)
                    shown.unlink(missing_ok=True)
                    if record["view"] == VIEWS[-1]:
                        break
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
