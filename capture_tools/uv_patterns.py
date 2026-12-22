#!/usr/bin/env python3
"""Encode paint coordinates as Gray-code stripe paints and decode captures of them.

Each paint carries three stripe patterns, one per color channel. All-white and
all-black paints give the per-pixel reference levels used to read the stripes.
"""
import numpy as np

BITS = 8  # stripes per axis = 2**BITS; 8 bits is 8 texels on a 2048 paint
WHITE, BLACK = "white", "black"
MIN_CONTRAST = 24
SMOOTH_RADIUS = 5  # pixels
SMOOTH_RANGE = 2.5 / 2**BITS  # larger UV differences are treated as panel edges


def gray(values: np.ndarray) -> np.ndarray:
    return values ^ (values >> 1)


def bit_planes() -> list[tuple[str, int]]:
    """(axis, bit) of every stripe pattern, coarsest first."""
    return [(axis, bit) for bit in reversed(range(BITS)) for axis in "uv"]


def paint_names() -> list[str]:
    count = -(-len(bit_planes()) // 3)
    return [WHITE, BLACK, *(f"code{index}" for index in range(count))]


def make_paint(name: str, size: int) -> np.ndarray:
    """Return a size x size RGB paint."""
    if name == WHITE:
        return np.full((size, size, 3), 255, np.uint8)
    paint = np.zeros((size, size, 3), np.uint8)
    if name == BLACK:
        return paint
    codes = gray(np.arange(size) * 2**BITS // size)
    first = int(name.removeprefix("code")) * 3
    for channel, (axis, bit) in enumerate(bit_planes()[first:first + 3]):
        stripes = ((codes >> bit) & 1).astype(np.uint8) * 255
        paint[:, :, channel] = stripes[None, :] if axis == "u" else stripes[:, None]
    return paint


def decode(captures: dict[str, np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
    """Return per-pixel UV (stripe centers, 0-1, origin top left) and validity."""
    white = captures[WHITE].astype(np.float32)
    black = captures[BLACK].astype(np.float32)
    contrast = white - black
    valid = contrast.min(axis=2) >= MIN_CONTRAST
    codes = {axis: np.zeros(valid.shape, np.int32) for axis in "uv"}
    for index, (axis, bit) in enumerate(bit_planes()):
        channel = index % 3
        level = captures[f"code{index // 3}"][:, :, channel].astype(np.float32)
        on = level > black[:, :, channel] + contrast[:, :, channel] / 2
        codes[axis] |= on.astype(np.int32) << bit
    uv = np.empty((*valid.shape, 2), np.float32)
    for index, axis in enumerate("uv"):
        value = codes[axis]
        shift = 1
        while shift < BITS:
            value = value ^ (value >> shift)
            shift *= 2
        uv[:, :, index] = (value + 0.5) / 2**BITS
    return uv, valid


def smooth(uv: np.ndarray, valid: np.ndarray) -> np.ndarray:
    """Average out stripe quantization without blending across panel edges."""
    rows, columns = np.flatnonzero(valid.any(axis=1)), np.flatnonzero(valid.any(axis=0))
    if not len(rows):
        return uv
    painted = np.s_[rows[0]:rows[-1] + 1, columns[0]:columns[-1] + 1]
    whole, uv, valid = uv.copy(), uv[painted], valid[painted]
    height, width = valid.shape
    total = np.zeros_like(uv)
    count = np.zeros((height, width, 1), np.float32)

    def window(size: int, shift: int) -> tuple[slice, slice]:
        return (slice(max(0, -shift), size - max(0, shift)),
                slice(max(0, shift), size - max(0, -shift)))

    for dy in range(-SMOOTH_RADIUS, SMOOTH_RADIUS + 1):
        for dx in range(-SMOOTH_RADIUS, SMOOTH_RADIUS + 1):
            (y, near_y), (x, near_x) = window(height, dy), window(width, dx)
            near = uv[near_y, near_x]
            step = np.abs(near - uv[y, x])
            same = (np.maximum(step[..., 0], step[..., 1]) <= SMOOTH_RANGE) & valid[near_y, near_x]
            total[y, x] += near * same[..., None]
            count[y, x] += same[..., None]
    whole[painted] = np.where(valid[..., None], total / np.maximum(count, 1), uv)
    return whole
