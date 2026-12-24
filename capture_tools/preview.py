#!/usr/bin/env python3
"""Preview a livery TGA on a car using captures from irpaint-capture."""
import argparse
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from uv_patterns import BLACK, WHITE, decode, paint_names, smooth

GAMMA = 2.4  # closest match to Paint Shop's own render of a known livery
TEXTURE_BLUR = 0.6  # texels at 2048; reduces aliasing in fine lettering


def load_rgb(path: Path) -> np.ndarray:
    with Image.open(path) as image:
        return np.array(image.convert("RGB"))


def to_linear(image: np.ndarray) -> np.ndarray:
    return (image.astype(np.float32) / 255) ** GAMMA


def render(livery: np.ndarray, captures: dict[str, np.ndarray],
           blur: float = TEXTURE_BLUR) -> tuple[np.ndarray, np.ndarray]:
    """Return the preview and the mask of pixels taken from the livery."""
    uv, valid = decode(captures)
    uv = smooth(uv, valid)
    height, width = livery.shape[:2]
    texture = to_linear(livery)
    sigma = blur * width / 2048
    if sigma > 0:
        texture = cv2.GaussianBlur(texture, (0, 0), sigma)
    paint = cv2.remap(
        texture, uv[:, :, 0] * width - 0.5, uv[:, :, 1] * height - 0.5,
        cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE,
    )
    white, black = to_linear(captures[WHITE]), to_linear(captures[BLACK])
    shaded = (black + np.maximum(white - black, 0) * paint) ** (1 / GAMMA)
    preview = np.clip(np.round(shaded * 255), 0, 255).astype(np.uint8)
    return np.where(valid[:, :, None], preview, captures[WHITE]), valid


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("livery", type=Path, help="livery image, normally a car_<id>.tga")
    parser.add_argument("--captures", type=Path, required=True, help="irpaint-capture output directory")
    parser.add_argument("--output", type=Path, required=True, help="preview image to write")
    args = parser.parse_args()
    try:
        livery = load_rgb(args.livery)
        captures = {name: load_rgb(args.captures / f"{name}.png") for name in paint_names()}
    except OSError as error:
        parser.error(str(error))
    preview, _ = render(livery, captures)
    try:
        Image.fromarray(preview).save(args.output)
    except (OSError, ValueError) as error:
        parser.error(f"cannot write {args.output}: {error}")
    print(f"wrote {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
