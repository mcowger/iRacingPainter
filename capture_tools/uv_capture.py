#!/usr/bin/env python3
"""Capture UV stripe paints from orbits around the car in Paint Shop."""
import argparse
import json
import signal
import sys
import time
from pathlib import Path

from PIL import Image

from sweep_capture import (
    DEFAULT_REGION, drag, image_difference, paint_shop, resolve_car, save_view, temporary_paint,
)
from uv_patterns import make_paint, paint_names

CHANGED = 1.0  # mean RGB levels; captures of an unchanged view differ by about 0.4
SETTLED = 0.8
RELOAD_TIMEOUT = 30
# (downward drag before the orbit, views, leftward drag between views)
# A full turn is about 861 px and 1 px down is about 0.37 degrees, so these circle the car
# at about 7, 36, 51, 66 and 23 degrees. Paint Shop stops tilting after about 180 px.
# Append new orbits rather than changing these, so existing captures can be extended.
DEFAULT_ORBITS = [[0, 16, 56], [80, 8, 112], [40, 8, 108], [50, 6, 144], [-130, 12, 72]]


def save_when_reloaded(client, region, previous: Path, path: Path) -> float:
    """Save the view once it differs from previous and has stopped changing."""
    start = time.monotonic()
    last = path.with_name(".last.png")
    try:
        save_view(client, region, last)
        while time.monotonic() - start < RELOAD_TIMEOUT:
            time.sleep(0.7)
            save_view(client, region, path)
            if (image_difference(path, previous) > CHANGED
                    and image_difference(path, last) < SETTLED):
                return time.monotonic() - start
            path.replace(last)
    finally:
        last.unlink(missing_ok=True)
    raise RuntimeError(f"Paint Shop did not show the new paint for {path.stem}")


def plan_views(orbits: list[list[int]]) -> list[tuple[dict, int, int]]:
    """Return each view's metadata record and the drag that reaches it from the previous view."""
    plan = []
    moved = [0, 0]
    for orbit, (down, views, left) in enumerate(orbits):
        for index in range(views):
            dx, dy = (-left, 0) if index else (0, down)
            moved = [moved[0] + dx, moved[1] + dy]
            plan.append(({"view": f"orbit{orbit}_{index:02d}", "drag": moved}, dx, dy))
    return plan


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--car", required=True, help="car display name or paint folder")
    parser.add_argument("--customer", type=int, required=True, help="iRacing customer ID, as in car_<id>.tga")
    parser.add_argument("--output", type=Path, required=True,
                        help="capture directory; views it already has are kept, and missing ones added")
    parser.add_argument("--size", type=int, default=2048, help="paint width and height")
    parser.add_argument("--zoom-out", type=int, default=3)
    parser.add_argument(
        "--orbit", type=int, nargs=3, action="append", metavar=("DOWN_PX", "VIEWS", "LEFT_PX"),
        help="drag down, then capture VIEWS views dragging left between them; repeatable, "
             "each continuing from the last; negative DOWN_PX drags up "
             "(default: 50 views in five rings, up to about 66 degrees)",
    )
    parser.add_argument("--reference", type=Path, help="also capture this livery TGA, for comparison")
    args = parser.parse_args(argv)
    orbits = args.orbit or DEFAULT_ORBITS
    if any(views < 1 or left < 1 for _, views, left in orbits):
        parser.error("orbits need VIEWS >= 1 and LEFT_PX >= 1")
    display_name, paint_dir = resolve_car(args.car)
    args.output.mkdir(parents=True, exist_ok=True)
    metadata = {
        "car": display_name, "paint_dir": paint_dir, "region": list(DEFAULT_REGION),
        "zoom_out": args.zoom_out, "paint_size": args.size, "views": [],
    }
    plan = plan_views(orbits)
    metadata_path = args.output / "metadata.json"
    if metadata_path.exists():
        existing = json.loads(metadata_path.read_text())
        records = existing["views"]
        if {**existing, "views": []} != metadata:
            parser.error("output directory holds captures of another car or with other settings")
        if records != [record for record, _, _ in plan[:len(records)]]:
            parser.error("output directory holds views from other orbits")
        metadata = existing
    elif any(args.output.rglob("*.png")):
        parser.error("output directory contains captures without metadata.json")
    done = len(metadata["views"])
    if done == len(plan):
        print(f"all {done} views are already captured")
        return 0

    paints = {}
    for name in paint_names():
        paints[name] = args.output / f"{name}.tga"
        Image.fromarray(make_paint(name, args.size)).save(paints[name], compression="tga_rle")
    if args.reference:
        paints["reference"] = args.reference

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    names = list(paints)
    with temporary_paint(paints[names[0]], paint_dir, args.customer) as install:
        with paint_shop(display_name, DEFAULT_REGION, args.zoom_out,
                        args.output / ".toggle-check.png") as client:
            for number, (record, dx, dy) in enumerate(plan):
                drag(client, DEFAULT_REGION, dx, dy)
                if number < done:
                    continue
                view = args.output / record["view"]
                view.mkdir(exist_ok=True)  # an interrupted run may have left part of this view
                # The first paint is already showing from the previous view.
                save_view(client, DEFAULT_REGION, view / f"{names[0]}.png")
                if number:
                    before = args.output / plan[number - 1][0]["view"] / f"{names[0]}.png"
                    if image_difference(view / f"{names[0]}.png", before) < CHANGED:
                        # Whatever blocked the drag may also cover the previous view, so redo both.
                        metadata["views"].pop()
                        metadata_path.write_text(json.dumps(metadata, indent=2) + "\n")
                        raise RuntimeError(
                            f"the camera did not move for {view.name}; close any window covering "
                            "Paint Shop, then run the same command again")
                for previous, name in zip(names, names[1:]):
                    install(paints[name])
                    save_when_reloaded(client, DEFAULT_REGION,
                                       view / f"{previous}.png", view / f"{name}.png")
                names.reverse()
                metadata["views"].append(record)
                metadata_path.write_text(json.dumps(metadata, indent=2) + "\n")
                print(f"captured {view.name}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
