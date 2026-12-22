#!/usr/bin/env python3
"""Write COLMAP feature masks that hide the tires in Paint Shop captures.

Tires are located by their yellow and violet sidewall lettering, so the
calibration paint must stay free of saturated colors.
"""
import argparse
from pathlib import Path

import cv2
import numpy as np

# OpenCV HSV ranges (hue 0-179).
YELLOW = ((18, 130, 70), (32, 255, 255))
SHADED_YELLOW = ((26, 75, 50), (35, 255, 130))
VIOLET = ((112, 75, 45), (130, 255, 255))
MIN_BLOB_PX = 6
LETTER_GAP_PX = 40
MIN_ARC_PX = 40
ARC_GAP_RATIO = 1.7
MAX_ARC_GAP_PX = 100
MIN_WHEEL_EXTENT_PX = 45
TIRE_SCALE = 1.22
TIRE_MARGIN_PX = 7


def lettering_blobs(image: np.ndarray) -> list[np.ndarray]:
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
    letters = (cv2.inRange(hsv, *YELLOW) | cv2.inRange(hsv, *SHADED_YELLOW)
               | cv2.inRange(hsv, *VIOLET))
    count, labels = cv2.connectedComponents(cv2.dilate(letters, np.ones((7, 7), np.uint8)))
    labels[letters == 0] = 0
    blobs = []
    for label in range(1, count):
        ys, xs = np.nonzero(labels == label)
        if len(xs) >= MIN_BLOB_PX:
            blobs.append(np.column_stack((xs, ys)).astype(np.float32))
    return blobs


def extent(points: np.ndarray) -> float:
    return float(np.linalg.norm(np.ptp(points, axis=0)))


def merge_nearby(blobs: list[np.ndarray], max_gap) -> list[np.ndarray]:
    """Repeatedly merge blobs whose nearest pixels are within max_gap(a, b)."""
    groups: list[np.ndarray] = []
    pending = list(blobs)
    while pending:
        current = pending.pop()
        for index, group in enumerate(groups):
            gaps = np.linalg.norm(current[:, None, :] - group[None, :, :], axis=2)
            if gaps.min() <= max_gap(current, group):
                pending.append(np.vstack((current, groups.pop(index))))
                break
        else:
            groups.append(current)
    return groups


def group_wheels(blobs: list[np.ndarray]) -> list[np.ndarray]:
    arcs = [arc for arc in merge_nearby(blobs, lambda a, b: LETTER_GAP_PX)
            if len(arc) >= MIN_ARC_PX]
    # A wheel's upper and lower arcs are separated by about their own length.
    wheels = merge_nearby(
        arcs, lambda a, b: min(MAX_ARC_GAP_PX, ARC_GAP_RATIO * min(extent(a), extent(b)))
    )
    return [wheel for wheel in wheels if extent(wheel) >= MIN_WHEEL_EXTENT_PX]


def tire_mask(image: np.ndarray) -> tuple[np.ndarray, int]:
    """Return a mask (0 = ignore, 255 = use) and the number of wheels found."""
    mask = np.full(image.shape[:2], 255, np.uint8)
    wheels = group_wheels(lettering_blobs(image))
    for wheel in wheels:
        hull = cv2.convexHull(wheel)[:, 0, :]
        center = (hull.min(axis=0) + hull.max(axis=0)) / 2
        outline = np.round(center + (hull - center) * TIRE_SCALE).astype(np.int32)
        cv2.fillConvexPoly(mask, outline, 0)
        cv2.polylines(mask, [outline], True, 0, 2 * TIRE_MARGIN_PX)
    return mask, len(wheels)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("captures", type=Path, help="directory of capture PNGs")
    parser.add_argument("--output", type=Path, required=True, help="mask directory")
    parser.add_argument("--preview", type=Path, help="also write tinted previews here")
    args = parser.parse_args()
    paths = sorted(args.captures.glob("*.png"))
    if not paths:
        parser.error(f"no PNG captures in {args.captures}")
    args.output.mkdir(parents=True, exist_ok=True)
    if args.preview:
        args.preview.mkdir(parents=True, exist_ok=True)
    for path in paths:
        image = cv2.imread(str(path), cv2.IMREAD_COLOR)
        if image is None:
            raise SystemExit(f"cannot read {path}")
        mask, wheels = tire_mask(image)
        # COLMAP looks for <image file name>.png in the mask directory.
        cv2.imwrite(str(args.output / f"{path.name}.png"), mask)
        if args.preview:
            image[mask == 0] = image[mask == 0] // 2 + np.array([0, 0, 127], np.uint8)
            cv2.imwrite(str(args.preview / path.name), image)
        print(f"{path.name}: {wheels} wheel(s), {np.mean(mask == 0):.1%} masked")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
