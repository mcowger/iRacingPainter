#!/usr/bin/env python3
"""Generate a black-and-white coded-target calibration paint texture."""

import argparse
import json

from PIL import Image, ImageDraw

GRID = 16  # 256 targets, the most an 8-bit ID can encode


def generate(width, height):
    if width < 128 or height < 128:
        raise ValueError("image dimensions must each be at least 128 pixels")

    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    cell_w, cell_h = width / GRID, height / GRID
    radius = int(min(cell_w, cell_h) * 0.38)
    markers = []
    bars = []
    for row in range(GRID):
        for col in range(GRID):
            marker_id = row * GRID + col
            cx = round((col + 0.5) * cell_w)
            cy = round((row + 0.5) * cell_h)
            # Angles are clockwise from the right (+x), as in Pillow.
            box = (cx - radius, cy - radius, cx + radius, cy + radius)
            draw.ellipse(box, fill="black")
            gap = 12
            draw.pieslice(box, -gap / 2, gap / 2, fill="white")
            inner = radius * 0.78
            draw.ellipse((cx - inner, cy - inner, cx + inner, cy + inner), fill="white")
            code_outer = radius * 0.70
            code_box = (cx - code_outer, cy - code_outer, cx + code_outer, cy + code_outer)
            for bit in range(8):
                if marker_id & (1 << bit):
                    draw.pieslice(code_box, bit * 45, (bit + 1) * 45, fill="black")
            center = radius * 0.38
            draw.ellipse((cx - center, cy - center, cx + center, cy + center), fill="white")
            dot = max(1, round(radius * 0.09))
            draw.ellipse((cx - dot, cy - dot, cx + dot, cy + dot), fill="black")
            markers.append({"id": marker_id, "center": [cx, cy]})

            # Bars lie above each target, inside their own cell.
            bar_width = max(8, round(radius * 1.5))
            bar_height = max(2, round(radius * 0.10))
            left = cx - bar_width // 2
            top = round(row * cell_h + cell_h * 0.07)
            segments = 8
            for segment in range(segments):
                x0 = left + segment * bar_width // segments
                x1 = left + (segment + 1) * bar_width // segments - 1
                draw.rectangle((x0, top, x1, top + bar_height - 1),
                               fill="black" if segment % 2 == 0 else "white")
            bars.append({"origin": [left, top], "width": bar_width,
                         "height": bar_height, "segments": segments,
                         "first_color": "black"})

    # Small uncoded dots are kept in otherwise empty cell corners.
    dots = []
    dot_radius = max(1, round(radius * 0.045))
    for row, col in ((1, 1), (1, GRID - 2), (GRID - 2, 1), (GRID - 2, GRID - 2)):
        x = round((col + 0.12) * cell_w)
        y = round((row + 0.88) * cell_h)
        draw.ellipse((x - dot_radius, y - dot_radius, x + dot_radius, y + dot_radius), fill="black")
        dots.append({"center": [x, y], "radius": dot_radius})

    metadata = {
        "size": [width, height], "grid": [GRID, GRID], "target_radius": radius,
        "cell_size": [cell_w, cell_h], "markers": markers,
        "scale_bars": bars, "non_coded_dots": dots,
        "coding": {"bits": 8, "bit_order": "least significant bit first",
                   "angle_origin": "right (+x)", "angle_direction": "clockwise",
                   "sector_degrees": 45, "black_sector": 1,
                   "orientation_gap_degrees": 12},
    }
    return image, metadata


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--size", type=int, nargs=2, metavar=("WIDTH", "HEIGHT"), required=True)
    parser.add_argument("--output", required=True, help="output TGA path")
    parser.add_argument("--metadata", required=True, help="output metadata JSON path")
    args = parser.parse_args()
    try:
        image, metadata = generate(*args.size)
    except ValueError as exc:
        parser.error(str(exc))
    image.save(args.output, format="TGA", compression="tga_rle")
    with open(args.metadata, "w", encoding="utf-8") as output:
        json.dump(metadata, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
