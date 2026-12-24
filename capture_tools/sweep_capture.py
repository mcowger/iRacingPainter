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

from PIL import Image, ImageChops, ImageOps, ImageStat

# Positions on the screen, with the iRacing window at the top left and 1920x1032 (a 1080p
# screen above the taskbar).
PAINT_SHOP_CLOSE = (1862, 69)
PAINT_ICON = (40, 268)
CUSTOM_PAINT_TOGGLE = (1828, 409)
CUSTOM_PAINT_REGION = (1800, 395, 56, 28)
DEFAULT_REGION = (42, 186, 1416, 508)
SIDE_PANEL_POINTER = (1663, 500)
CAR_NAME_REGION = (1478, 236, 380, 36)
SELECT_NEW_CAR = (1663, 289)
SEARCH_BOX = (1545, 370)  # with the car list scrolled to its top
LIST_REGION = (1610, 345, 215, 215)
LIST_POINTER = (1663, 450)
NO_RESULTS_REGION = (1532, 416, 140, 22)  # the "No results found" message
RESULT_X = 1640
TEXT_LEVEL = 150
MIN_TEXT_HEIGHT = 8
LIST_EDGE = 25
MODEL_LOAD = 10  # seconds for the 3D view to show a newly selected car
DEFAULT_CAR = "Acura ARX-06 GTP"
PAINT_DIR_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]*$")
LOCAL = sys.platform == "win32"  # iRacing is on this PC; otherwise it is reached by VNC and SSH
SEARCH_ATTEMPTS = 20


class CarNotFound(RuntimeError):
    """Paint Shop's search does not list the car."""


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
def temporary_paint(paint: Path, paint_dir: str, customer: int, name: str = "car_{}.tga"):
    """Install paint on the iRacing PC, setting any existing paint aside as .bak meanwhile.

    Yields a function that replaces the installed paint with another file.
    """
    if LOCAL:
        import local_pc
        with local_pc.temporary_paint(paint, paint_dir, customer, name=name) as install:
            yield install
        return
    directory = f"$HOME/Documents/iRacing/paint/{paint_dir}"
    target = f"{directory}/{name.format(customer)}"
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


def search_cars(text: str) -> list[str]:
    """Return the names of the cars whose name or paint folder has every word of text."""
    cars = json.loads(Path(__file__).with_name("car_paths.json").read_text(encoding="utf-8"))["cars"]
    words = [name_key(word) for word in text.split() if name_key(word)]
    if not words:
        return []
    return [name for name, folder in cars.items()
            if all(word in name_key(name) or word in name_key(folder) for word in words)]


def resolve_car(requested: str, paint_dir_override: str | None = None) -> tuple[str, str]:
    mapping_path = Path(__file__).with_name("car_paths.json")
    try:
        cars = json.loads(mapping_path.read_text(encoding="utf-8"))["cars"]
    except (OSError, KeyError, json.JSONDecodeError) as error:
        raise SystemExit(f"cannot read {mapping_path}: {error}")

    def validate(folder: str) -> str:
        if not PAINT_DIR_PATTERN.fullmatch(folder):
            raise SystemExit(f"invalid paint folder name: {folder!r}")
        return folder

    query = name_key(requested)
    if paint_dir_override is not None:
        display = requested.strip()
        for name, folder in cars.items():
            if name_key(name) == query or name_key(folder) == query:
                display = name
                break
        return display, validate(paint_dir_override.strip())

    name_match = [pair for pair in cars.items() if name_key(pair[0]) == query]
    if name_match:
        return name_match[0][0], validate(name_match[0][1])
    folder_match = [pair for pair in cars.items() if name_key(pair[1]) == query]
    if folder_match:
        return folder_match[0][0], validate(folder_match[0][1])
    partial = [
        pair for pair in cars.items()
        if query in name_key(pair[0]) or query in name_key(pair[1])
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


def ocr_image(image, scratch: Path) -> str:
    """Read one line of text from a picture."""
    if shutil.which("tesseract") is None:
        raise RuntimeError("tesseract is required to verify the selected car")
    image.convert("RGB").resize(
        (image.width * 3, image.height * 3), Image.Resampling.LANCZOS
    ).save(scratch)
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


def grab(client, region: tuple[int, int, int, int], scratch: Path):
    scratch.unlink(missing_ok=True)
    client.captureRegion(str(scratch), *region)
    with Image.open(scratch) as image:
        picture = image.convert("RGB")
    scratch.unlink()
    return picture


def ocr_region(client, region: tuple[int, int, int, int], scratch: Path) -> str:
    return ocr_image(grab(client, region, scratch), scratch)


def same_car(shown: str, wanted: str) -> bool:
    """Compare two car names, either of which the car list may have cut off with dots."""
    a, b = name_key(shown), name_key(wanted)
    if not a or not b:
        return False
    cut = [text.rstrip().endswith(("..", "\u2026")) for text in (shown, wanted)]
    return a == b or (cut[0] and b.startswith(a)) or (cut[1] and a.startswith(b))


def list_rows(client, scratch: Path) -> tuple[list[tuple[str, int]], bytes]:
    """Return each fully visible name in the open car list with its screen height, and the pixels."""
    picture = grab(client, LIST_REGION, scratch)
    width, height = picture.size
    gray = picture.convert("L")
    if ImageStat.Stat(gray).median[0] > TEXT_LEVEL:  # the light theme: dark text on white
        gray = ImageOps.invert(gray)
    levels = gray.tobytes()
    lit = [max(levels[y * width:(y + 1) * width]) > TEXT_LEVEL for y in range(height)]
    rows, y = [], 0
    while y < height:
        if not lit[y]:
            y += 1
            continue
        top = y
        while y < height and lit[y]:
            y += 1
        # Rows near an edge may be cut off; scrolling brings every row clear of them.
        if top < LIST_EDGE or y > height - LIST_EDGE or y - top < MIN_TEXT_HEIGHT:
            continue
        line = gray.crop((0, max(0, top - 5), width, min(height, y + 5)))
        text = ocr_image(ImageOps.invert(line), scratch)
        if name_key(text) and not name_key(text).startswith("carname"):
            rows.append((text, LIST_REGION[1] + (top + y) // 2))
    return rows, levels


def scroll(client, ticks: int) -> None:
    """Scroll the wheel under the pointer; positive ticks go down."""
    button = 5 if ticks > 0 else 4
    for _ in range(abs(ticks)):
        client.mouseDown(button)
        client.mouseUp(button)
        time.sleep(0.05)


def open_car_list(client, scratch: Path) -> None:
    click(client, *SELECT_NEW_CAR, settle=0.5)
    for _ in range(SEARCH_ATTEMPTS):
        time.sleep(0.5)
        if list_rows(client, scratch)[0]:
            return
    raise RuntimeError("Paint Shop's car list did not open")


def selected_car(client, scratch: Path) -> str:
    # The panel can still be loading, so wait for the same name twice in a row.
    current = ""
    for _ in range(12):
        previous, current = current, ocr_region(client, CAR_NAME_REGION, scratch)
        if name_key(current) and name_key(current) == name_key(previous):
            break
        time.sleep(0.5)
    return current


def assert_selected_car(client, scratch: Path, expected: str, attempts: int = 5) -> str:
    last = ""
    for _ in range(attempts):
        last = ocr_region(client, CAR_NAME_REGION, scratch)
        if same_car(last, expected):
            return last
        time.sleep(0.6)
    raise RuntimeError(f"selected car reads {last!r}, expected {expected!r}")


def select_car(client, scratch: Path, display_name: str) -> str:
    """Select the car in Paint Shop and return the name it then shows."""
    current = selected_car(client, scratch)
    if same_car(current, display_name):
        print(f"car already selected: {current}", flush=True)
        return current
    open_car_list(client, scratch)
    # The list does not always open at its top, which moves the search box.
    client.mouseMove(*LIST_POINTER)
    scroll(client, -80)
    time.sleep(1.0)
    click(client, *SEARCH_BOX, settle=0.4)
    for char in display_name.rstrip(". \u2026"):
        client.keyPress(char)
        time.sleep(0.04)
    rows = []
    for _ in range(SEARCH_ATTEMPTS):
        time.sleep(0.5)
        rows, _ = list_rows(client, scratch)
        matches = [row for row in rows if same_car(row[0], display_name)]
        if matches:
            break
        if name_key(ocr_region(client, NO_RESULTS_REGION, scratch)) == "noresultsfound":
            raise CarNotFound(f"searching for {display_name!r} found nothing")
    else:
        found = ", ".join(repr(text) for text, _ in rows) or "nothing"
        wanted = name_key(display_name)
        # Only a list of longer names holding this one shows the search worked without it.
        if not rows or any(wanted not in name_key(text) and not text.endswith(("..", "\u2026"))
                           for text, _ in rows):
            raise RuntimeError(f"Paint Shop's car search did not work; its list shows {found}")
        raise CarNotFound(f"searching for {display_name!r} found {found}")
    exact = [row for row in matches if name_key(row[0]) == name_key(display_name)]
    click(client, RESULT_X, (exact or matches)[0][1], settle=1.2)
    current = assert_selected_car(client, scratch, display_name)
    time.sleep(MODEL_LOAD)
    print(f"selected car: {current}", flush=True)
    return current


def click(client, x: int, y: int, settle: float = 0.5) -> None:
    client.mouseMove(x, y)
    time.sleep(0.12)
    client.mouseDown(1)
    time.sleep(0.08)
    client.mouseUp(1)
    time.sleep(settle)


def toggle_on(client, scratch: Path, region: tuple[int, int, int, int]) -> bool:
    scratch.unlink(missing_ok=True)
    client.captureRegion(str(scratch), *region)
    with Image.open(scratch) as image:
        green = sum(1 for r, g, b in image.convert("RGB").getdata()
                    if g - r > 25 and g - b > 15)
    scratch.unlink(missing_ok=True)
    return green > 20


def custom_paint_on(client, scratch: Path) -> bool:
    return toggle_on(client, scratch, CUSTOM_PAINT_REGION)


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
    # The side panel keeps its scroll position between openings.
    client.mouseMove(*SIDE_PANEL_POINTER)
    scroll(client, -30)
    time.sleep(1.0)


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
    if LOCAL:
        from local_pc import LocalClient
        client = LocalClient()
    else:
        from vncdotool import api
        client = api.connect(
            setting("IRACING_VNC_HOST"), password=setting("VNCDOTOOL_PASSWORD"), timeout=20)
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
        close_paint_shop(client)


def close_paint_shop(client) -> None:
    """Reopen Paint Shop's underlying page, discarding the capture's state, and disconnect."""
    try:
        reopen_paint_shop(client)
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
