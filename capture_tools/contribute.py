#!/usr/bin/env python3
"""Capture one of your cars on this Windows PC and zip it up to send to the project."""
import argparse
import json
import os
import sys
import tempfile
import time
import traceback
import zipfile
import _thread
from pathlib import Path

import sweep_capture
import uv_capture

ABORT_KEYS = "<ctrl>+<alt>+q"
MAX_MATCHES = 15
TITLE_REGION = (68, 52, 100, 28)
DECALS_TOGGLE_REGION = (1800, 441, 56, 16)


def version() -> str:
    path = Path(__file__).with_name("VERSION")
    return path.read_text().strip() if path.exists() else "source"


def use_bundled_tesseract() -> None:
    bundled = Path(__file__).with_name("tesseract")
    if bundled.is_dir():
        os.environ["PATH"] = f"{bundled}{os.pathsep}{os.environ['PATH']}"
        os.environ["TESSDATA_PREFIX"] = str(bundled / "tessdata")


def self_test() -> None:
    """Check that the bundled programs work, without needing iRacing."""
    from PIL import Image, ImageDraw, ImageFont

    class Screen:
        def captureRegion(self, path, *_):
            image = Image.new("RGB", (200, 40), "black")
            ImageDraw.Draw(image).text((10, 8), "Paint Shop", "white", ImageFont.load_default(20))
            image.save(path)

    text = sweep_capture.ocr_region(
        Screen(), (0, 0, 200, 40), Path(tempfile.gettempdir()) / "irpaint-self-test.png")
    if sweep_capture.name_key(text) != "paintshop":
        raise RuntimeError(f"OCR read {text!r}")
    import local_pc  # noqa: F401
    from pynput import keyboard, mouse  # noqa: F401
    sweep_capture.resolve_car("Ford Mustang GT3")
    print("self-test passed")


def open_paint_shop(client, check: Path, scratch: Path) -> None:
    sweep_capture.reopen_paint_shop(client)
    title = sweep_capture.ocr_region(client, TITLE_REGION, scratch)
    if sweep_capture.name_key(title) != "paintshop":
        client.captureRegion(str(check), *client.reference_window)
        raise RuntimeError(
            f"Paint Shop did not open as expected; see {check}. "
            "The iRacing UI must be on its main page, at its normal zoom")


def choose_car() -> str:
    """Ask for part of a car's name until exactly one car is picked."""
    matches: list[str] = []
    while True:
        answer = input("Car (part of its name, such as mustang gt3): ").strip()
        if matches and answer.isdigit() and 1 <= int(answer) <= len(matches):
            return matches[int(answer) - 1]
        matches = sweep_capture.search_cars(answer)
        if not matches:
            print("no car matches; try fewer or other words")
        elif len(matches) > MAX_MATCHES:
            print(f"{len(matches)} cars match; type more of the name")
            matches = []
        else:
            for number, name in enumerate(matches, 1):
                print(f"{number:4}  {name}")
            print("Type the number of your car, or search again.")


def preflight(client, car: str, check: Path) -> None:
    """Select the car and check the layout, before any paint file is touched."""
    scratch = Path(tempfile.gettempdir()) / "irpaint-check.png"
    sweep_capture.reopen_paint_shop(client)
    title = sweep_capture.ocr_region(client, TITLE_REGION, scratch)
    if sweep_capture.name_key(title) != "paintshop":
        client.captureRegion(str(check), *client.reference_window)
        raise RuntimeError(
            f"Paint Shop did not open as expected; see {check}. "
            "The iRacing UI must be on its main page, at its normal zoom")
    try:
        sweep_capture.select_car(client, scratch, car)
    except sweep_capture.CarNotFound as error:
        raise sweep_capture.CarNotFound(f"You do not own the {car}: Paint Shop does not list it.") from error
    except RuntimeError as error:
        client.captureRegion(str(check), *client.reference_window)
        raise RuntimeError(f"{error}; see {check}") from error
    if sweep_capture.toggle_on(client, scratch, DECALS_TOGGLE_REGION):
        raise RuntimeError("turn off Show Custom Decals in Paint Shop, then run again")
    client.captureRegion(str(check), *client.reference_window)
    print(f"checks passed; {check} shows what will be captured", flush=True)


def package(output: Path, paint_dir: str, folder: Path) -> Path:
    archive = folder / f"irpaint-{paint_dir}.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_STORED) as bundle:  # PNGs do not shrink
        bundle.writestr(f"{paint_dir}/contributor.json", json.dumps({
            "version": version(), "captured": time.strftime("%Y-%m-%d"),
        }) + "\n")
        for path in sorted([output / "metadata.json", *output.glob("orbit*/*.png")]):
            bundle.write(path, f"{paint_dir}/{path.relative_to(output).as_posix()}")
    return archive


def run(args: argparse.Namespace) -> None:
    from local_pc import LocalClient, Windows

    print("iRacing car capture\n\nStart the iRacing UI and leave it on its main page. "
          "Its window will be moved and resized.\n")
    customer = str(args.customer or input(
        "Your iRacing customer ID (a number, on your account page): ").strip())
    if not customer.isdigit():
        raise SystemExit("the customer ID is a number")
    base = Windows().documents() / "irpaint-captures"
    base.mkdir(parents=True, exist_ok=True)

    car = sweep_capture.resolve_car(args.car)[0] if args.car else None

    from pynput.keyboard import GlobalHotKeys
    hotkey = GlobalHotKeys({ABORT_KEYS: _thread.interrupt_main})
    hotkey.start()
    try:
        while True:
            display_name = car or choose_car()
            client = LocalClient()
            try:
                preflight(client, display_name, base / "check.png")
                break
            except sweep_capture.CarNotFound as error:
                if car:
                    raise
                print(f"\n{error}\nStarting over; click this window.")
            finally:
                sweep_capture.close_paint_shop(client)
        _, paint_dir = sweep_capture.resolve_car(display_name)
        if args.check:
            return
        output = args.output or base / paint_dir
        print(f"\nCapturing the {display_name} takes up to half an hour. Do not use the mouse or "
              "keyboard until it finishes.\nTo stop, press Ctrl+Alt+Q; run again to continue.",
              flush=True)
        if not args.yes:
            input("Press Enter to start...")
        uv_capture.main(["--car", display_name, "--customer", customer, "--output", str(output)])
    finally:
        hotkey.stop()
    archive = package(output, paint_dir, Windows().desktop())
    print(f"\nDone. Please upload this file:\n\n  {archive}\n")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--car", help="car display name or paint folder; default: ask")
    parser.add_argument("--customer", type=int, help="your iRacing customer ID")
    parser.add_argument("--output", type=Path, help="default: Documents/irpaint-captures/<car>")
    parser.add_argument("--check", action="store_true", help="only check that capturing would work")
    parser.add_argument("--yes", action="store_true", help="do not wait for Enter before starting")
    parser.add_argument("--self-test", action="store_true", help="check the program itself and exit")
    args = parser.parse_args()
    if args.self_test:
        use_bundled_tesseract()
        self_test()
        return 0
    if sys.platform != "win32":
        parser.error("this runs on the Windows PC with iRacing; elsewhere use uv_capture.py")
    interactive = len(sys.argv) == 1
    use_bundled_tesseract()
    status = 0
    try:
        run(args)
    except KeyboardInterrupt:
        print("\nstopped; run again to continue")
        status = 130
    except SystemExit as error:
        print(error)
        status = 1
    except Exception:
        traceback.print_exc()
        status = 1
    if interactive:  # a double-clicked console would close before this can be read
        input("Press Enter to close...")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
