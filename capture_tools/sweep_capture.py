#!/usr/bin/env python3
"""Capture fixed-drag vertical and horizontal camera sweeps in iRacing Paint Shop."""
import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import unicodedata
from contextlib import contextmanager
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

PAINT_SHOP_CLOSE = (2362, 94)
PAINT_ICON = (41, 290)
CUSTOM_PAINT_TOGGLE = (2326, 434)
DEFAULT_REGION = (45, 215, 1900, 735)
CAR_NAME_REGION = (1970, 255, 370, 45)
SELECT_NEW_CAR = (2162, 305)
SEARCH_CLEAR = (2115, 398)
FIRST_RESULT_REGION = (2100, 465, 250, 50)
FIRST_RESULT = (2160, 488)
DEFAULT_CAR = "Acura ARX-06 GTP"
PAINT_DIR_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]*$")


def setting(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise SystemExit(f"{name} is not set; see .env.example")
    return value


def remote(command: str) -> str:
    result = subprocess.run(
        ["ssh", "-q", "-o", "ConnectTimeout=8", setting("IRACING_SSH_HOST"),
         "$ErrorActionPreference='Stop'; " + command],
        text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "ssh command failed")
    return result.stdout.strip()


@contextmanager
def temporary_paint(paint: Path, paint_dir: str, customer: int):
    """Install paint on the iRacing PC, setting any existing paint aside as .bak meanwhile.

    Yields a function that replaces the installed paint with another file.
    """
    directory = f"$HOME/Documents/iRacing/paint/{paint_dir}"
    target = f"{directory}/car_{customer}.tga"
    backup = f"{target}.bak"
    upload = f"$HOME/.iracing-painter-{os.getpid()}-{time.time_ns()}.tga"
    digests = []

    def install(source: Path) -> None:
        digests.append(hashlib.sha256(source.read_bytes()).hexdigest())
        subprocess.run(
            ["scp", "-q", str(source), f"{setting('IRACING_SSH_HOST')}:{upload.removeprefix('$HOME/')}"],
            check=True, timeout=60,
        )
        remote(f'Move-Item -Force -LiteralPath "{upload}" -Destination "{target}"')

    if remote(f'if (Test-Path -LiteralPath "{backup}") {{ "YES" }}') == "YES":
        raise SystemExit(
            f"refusing: {backup} already exists, probably from an interrupted run; "
            "restore or remove it first"
        )
    original = remote(
        f'if (Test-Path -LiteralPath "{target}") '
        f'{{ (Get-FileHash -LiteralPath "{target}").Hash }}'
    )
    created_dir = remote(f'if (Test-Path -LiteralPath "{directory}") {{ "YES" }}') != "YES"
    try:
        if created_dir:
            remote(f'New-Item -ItemType Directory -Path "{directory}" -Force | Out-Null')
        if original:
            remote(f'Move-Item -LiteralPath "{target}" -Destination "{backup}"')
            print(f"existing paint renamed to {backup}", flush=True)
        install(paint)
        yield install
    finally:
        # Only our own paint is deleted; this Move-Item fails rather than overwrite.
        ours = ", ".join(f"'{digest}'" for digest in digests) or "''"
        cleanup = (
            f'if (Test-Path -LiteralPath "{upload}") {{ Remove-Item -LiteralPath "{upload}" -Force }}; '
            f'if ((Test-Path -LiteralPath "{target}") -and '
            f'(@({ours}) -contains (Get-FileHash -LiteralPath "{target}").Hash)) '
            f'{{ Remove-Item -LiteralPath "{target}" -Force }}; '
        )
        if original:
            cleanup += (
                f'if (Test-Path -LiteralPath "{backup}") '
                f'{{ Move-Item -LiteralPath "{backup}" -Destination "{target}" }}; '
                f'(Get-FileHash -LiteralPath "{target}").Hash'
            )
        elif created_dir:
            cleanup += (
                f'if ((Test-Path -LiteralPath "{directory}") -and '
                f'(-not (Get-ChildItem -LiteralPath "{directory}" -Force))) '
                f'{{ [IO.Directory]::Delete("{directory}") }}'
            )
        try:
            restored = remote(cleanup)
        except (RuntimeError, subprocess.SubprocessError) as error:
            message = f"paint cleanup failed: {error}"
            if original:
                message += f"; the original paint may still be at {backup}"
            raise RuntimeError(message) from error
        if original:
            if restored != original:
                raise RuntimeError(f"{target} does not match the original paint; check {backup}")
            print("original paint restored and verified", flush=True)


def resolve_car(requested: str, paint_dir_override: str | None = None) -> tuple[str, str]:
    mapping_path = Path(__file__).with_name("car_paths.json")
    try:
        cars = json.loads(mapping_path.read_text())["cars"]
    except (OSError, KeyError, json.JSONDecodeError) as error:
        raise SystemExit(f"cannot read {mapping_path}: {error}")

    def norm(value: str) -> str:
        return " ".join(value.casefold().split())

    def validate(folder: str) -> str:
        if not PAINT_DIR_PATTERN.fullmatch(folder):
            raise SystemExit(f"invalid paint folder name: {folder!r}")
        return folder

    query = norm(requested)
    if paint_dir_override is not None:
        display = requested.strip()
        for name, folder in cars.items():
            if norm(name) == query or norm(folder) == query:
                display = name
                break
        return display, validate(paint_dir_override.strip())

    name_match = [pair for pair in cars.items() if norm(pair[0]) == query]
    if name_match:
        return name_match[0][0], validate(name_match[0][1])
    folder_match = [pair for pair in cars.items() if norm(pair[1]) == query]
    if folder_match:
        return folder_match[0][0], validate(folder_match[0][1])
    partial = [
        pair for pair in cars.items()
        if query in norm(pair[0]) or query in norm(pair[1])
    ]
    if len(partial) == 1:
        return partial[0][0], validate(partial[0][1])
    if len(partial) > 1:
        options = ", ".join(name for name, _ in partial[:8])
        raise SystemExit(f"car {requested!r} is ambiguous; matches: {options}")
    raise SystemExit(
        f"unknown car {requested!r}; add it to {mapping_path.name} or pass --paint-dir"
    )


def name_key(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed.casefold() if ch.isalnum())


def ocr_region(
    client, region: tuple[int, int, int, int], scratch: Path
) -> str:
    if shutil.which("tesseract") is None:
        raise RuntimeError("tesseract is required to verify the selected car")
    scratch.unlink(missing_ok=True)
    client.captureRegion(str(scratch), *region)
    with Image.open(scratch) as image:
        enlarged = image.convert("RGB").resize(
            (image.width * 3, image.height * 3), Image.Resampling.LANCZOS
        )
    enlarged.save(scratch)
    try:
        result = subprocess.run(
            ["tesseract", str(scratch), "stdout", "--psm", "7"],
            text=True, capture_output=True, timeout=10,
        )
    finally:
        scratch.unlink(missing_ok=True)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "tesseract failed")
    return result.stdout.strip()


def assert_selected_car(
    client, scratch: Path, expected: str, attempts: int = 5
) -> None:
    last = ""
    for _ in range(attempts):
        last = ocr_region(client, CAR_NAME_REGION, scratch)
        if name_key(last) == name_key(expected):
            return
        time.sleep(0.6)
    raise RuntimeError(f"selected car reads {last!r}, expected {expected!r}")


def select_car(client, scratch: Path, display_name: str) -> None:
    # The panel can still be loading, so wait for the same name twice in a row.
    current = ""
    for _ in range(12):
        previous, current = current, ocr_region(client, CAR_NAME_REGION, scratch)
        if name_key(current) and name_key(current) == name_key(previous):
            break
        time.sleep(0.5)
    if name_key(current) == name_key(display_name):
        print(f"car already selected: {current}", flush=True)
        return
    click(client, *SELECT_NEW_CAR, settle=0.8)
    click(client, *SEARCH_CLEAR, settle=0.4)
    for char in display_name:
        client.keyPress(char)
        time.sleep(0.04)
    time.sleep(2.0)
    first = ocr_region(client, FIRST_RESULT_REGION, scratch)
    if name_key(first) != name_key(display_name):
        raise RuntimeError(
            f"first search result reads {first!r}, expected {display_name!r}"
        )
    click(client, *FIRST_RESULT, settle=1.2)
    assert_selected_car(client, scratch, display_name)
    print(f"selected car: {display_name}", flush=True)


def click(client, x: int, y: int, settle: float = 0.5) -> None:
    client.mouseMove(x, y)
    time.sleep(0.12)
    client.mouseDown(1)
    time.sleep(0.08)
    client.mouseUp(1)
    time.sleep(settle)


def custom_paint_on(client, scratch: Path) -> bool:
    scratch.unlink(missing_ok=True)
    client.captureRegion(str(scratch), 2298, 420, 56, 28)
    with Image.open(scratch) as image:
        green = sum(1 for r, g, b in image.convert("RGB").getdata()
                    if g - r > 25 and g - b > 15)
    scratch.unlink(missing_ok=True)
    return green > 20


def drag(client, region: tuple[int, int, int, int], dx: int, dy: int) -> None:
    if not dx and not dy:
        return
    x, y, width, height = region
    cx, cy = x + width // 2, y + height // 2
    client.mouseMove(cx, cy)
    time.sleep(0.2)
    client.mouseDown(1)
    try:
        time.sleep(0.2)
        for step in range(1, 11):
            client.mouseMove(cx + dx * step // 10, cy + dy * step // 10)
            time.sleep(0.07)
    finally:
        client.mouseUp(1)
    time.sleep(1.2)


def save_view(client, region: tuple[int, int, int, int], path: Path) -> None:
    client.captureRegion(str(path), *region)
    with Image.open(path) as image:
        low, high = image.convert("L").getextrema()
    if high - low < 10:
        raise RuntimeError(f"blank capture: {path}")


def ensure_custom_paint(client, scratch: Path) -> None:
    for _ in range(10):
        if custom_paint_on(client, scratch):
            return
        time.sleep(0.5)
    click(client, *CUSTOM_PAINT_TOGGLE, settle=1.5)
    for _ in range(6):
        if custom_paint_on(client, scratch):
            return
        time.sleep(0.5)
    raise RuntimeError("could not enable Show Custom Paint")


def reopen_paint_shop(client) -> None:
    """Close and reopen Paint Shop so the camera returns to its default view."""
    click(client, *PAINT_SHOP_CLOSE, settle=1.2)
    click(client, *PAINT_ICON, settle=2.5)


def image_difference(a: Path, b: Path) -> float:
    """Return the mean difference of the color channel that differs most."""
    with Image.open(a) as first, Image.open(b) as second:
        return max(ImageStat.Stat(
            ImageChops.difference(first.convert("RGB"), second.convert("RGB"))
        ).mean)


def zoom_out(client, region, ticks: int) -> None:
    if not ticks:
        return
    x, y, width, height = region
    client.mouseMove(x + width // 2, y + height // 2)
    time.sleep(0.2)
    for _ in range(ticks):
        client.mouseDown(5)
        client.mouseUp(5)
        time.sleep(0.2)
    time.sleep(0.8)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--car", default=DEFAULT_CAR,
        help="car display name or paint folder (see car_paths.json)",
    )
    parser.add_argument(
        "--paint-dir", help="Documents/iRacing/paint subfolder; overrides car mapping",
    )
    parser.add_argument("--customer", type=int, required=True, help="iRacing customer ID, as in car_<id>.tga")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--size", type=int, nargs=2, default=[2048, 2048], metavar=("WIDTH", "HEIGHT"))
    parser.add_argument("--region", type=int, nargs=4, default=list(DEFAULT_REGION), metavar=("X", "Y", "WIDTH", "HEIGHT"))
    parser.add_argument("--v-offset-px", type=int, default=60, help="rightward drag before the vertical sweep, so the overhead view fits the frame")
    parser.add_argument("--v-steps", type=int, default=18, help="number of downward drags in the vertical sweep")
    parser.add_argument("--v-step-px", type=int, default=10, help="pointer-drag distance per vertical step")
    parser.add_argument("--h-steps", type=int, default=40, help="number of leftward drags in the horizontal sweep")
    parser.add_argument("--h-step-px", type=int, default=22, help="pointer-drag distance per horizontal step")
    parser.add_argument("--zoom-out", type=int, default=3, help="wheel-down ticks before each sweep to provide framing margin")
    args = parser.parse_args()
    if min(args.v_steps, args.v_step_px, args.h_steps, args.h_step_px) < 1:
        parser.error("step counts and step distances must be positive")
    display_name, paint_dir = resolve_car(args.car, args.paint_dir)
    args.output.mkdir(parents=True, exist_ok=True)
    if any(args.output.glob("*.png")):
        parser.error("output directory already contains captures")

    paint_path = args.output / "target_paint.tga"
    paint_metadata = args.output / "target_metadata.json"
    subprocess.run(
        [sys.executable, str(Path(__file__).with_name("markers.py")),
         "--size", *map(str, args.size),
         "--output", str(paint_path), "--metadata", str(paint_metadata)],
        check=True,
    )
    # Exit through the cleanup handlers when terminated.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    with temporary_paint(paint_path, paint_dir, args.customer):
        capture_sweeps(args, display_name, paint_dir, paint_metadata)
    return 0


@contextmanager
def paint_shop(display_name: str, region: tuple[int, int, int, int], zoom: int, scratch: Path):
    """Open Paint Shop on the car's default view with its custom paint shown."""
    from vncdotool import api
    client = api.connect(setting("IRACING_VNC_HOST"), password=setting("VNCDOTOOL_PASSWORD"), timeout=20)
    try:
        reopen_paint_shop(client)
        select_car(client, scratch, display_name)
        ensure_custom_paint(client, scratch)
        zoom_out(client, region, zoom)
        yield client
    finally:
        try:
            if custom_paint_on(client, scratch):
                click(client, *CUSTOM_PAINT_TOGGLE, settle=1.0)
        except Exception:
            pass
        try:
            click(client, *PAINT_SHOP_CLOSE, settle=1.2)
            click(client, *PAINT_ICON, settle=2.5)
        except Exception:
            pass
        client.disconnect()


def capture_sweeps(
    args: argparse.Namespace, display_name: str, paint_dir: str, paint_metadata: Path
) -> None:
    scratch = args.output / ".toggle-check.png"
    views = []
    with paint_shop(display_name, tuple(args.region), args.zoom_out, scratch) as client:
        save_view(client, tuple(args.region), args.output / "v00_default.png")
        views.append({"file": "v00_default.png", "axis": "start", "drag": [0, 0]})
        print("captured v00_default", flush=True)
        drag(client, tuple(args.region), args.v_offset_px, 0)
        name = f"v00_right_px{args.v_offset_px}.png"
        save_view(client, tuple(args.region), args.output / name)
        views.append({"file": name, "axis": "vertical", "drag": [args.v_offset_px, 0]})
        print(f"captured {name}", flush=True)
        for step in range(1, args.v_steps + 1):
            drag(client, tuple(args.region), 0, args.v_step_px)
            name = f"v{step:02d}_down_px{step * args.v_step_px}.png"
            save_view(client, tuple(args.region), args.output / name)
            views.append({"file": name, "axis": "vertical", "drag": [args.v_offset_px, step * args.v_step_px]})
            print(f"captured {name}", flush=True)

        reopen_paint_shop(client)
        assert_selected_car(client, scratch, display_name)
        ensure_custom_paint(client, scratch)
        zoom_out(client, tuple(args.region), args.zoom_out)
        save_view(client, tuple(args.region), args.output / "h00_default.png")
        views.append({"file": "h00_default.png", "axis": "reset", "drag": [0, 0]})
        reset_diff = image_difference(args.output / "v00_default.png", args.output / "h00_default.png")
        print(f"captured h00_default; reset diff={reset_diff:.3f}", flush=True)
        for step in range(1, args.h_steps + 1):
            drag(client, tuple(args.region), -args.h_step_px, 0)
            name = f"h{step:02d}_left_px{step * args.h_step_px}.png"
            save_view(client, tuple(args.region), args.output / name)
            views.append({"file": name, "axis": "horizontal", "drag": [-step * args.h_step_px, 0]})
            print(f"captured {name}", flush=True)

        metadata = {
            "car": display_name,
            "paint_dir": paint_dir,
            "customer": args.customer,
            "region": list(args.region),
            "v_offset_px": args.v_offset_px,
            "v_steps": args.v_steps,
            "v_step_px": args.v_step_px,
            "h_steps": args.h_steps,
            "h_step_px": args.h_step_px,
            "zoom_out": args.zoom_out,
            "paint": json.loads(paint_metadata.read_text()),
            "reset_diff": reset_diff,
            "views": views,
        }
        (args.output / "metadata.json").write_text(json.dumps(metadata, indent=2) + "\n")


if __name__ == "__main__":
    raise SystemExit(main())
