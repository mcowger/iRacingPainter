#!/usr/bin/env python3
"""Build a car mesh with paint coordinates from irpaint-capture's multi-view captures.

Every captured pixel decodes to a paint coordinate, so views are matched by paint
cell rather than by image features. COLMAP solves the camera poses, each cell is
triangulated from the views that see it, and cells that are neighbors on the paint
become neighbors in the mesh.
"""
import argparse
import json
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor
from itertools import combinations
from pathlib import Path

import cv2
import numpy as np
import pycolmap
from PIL import Image
from scipy import ndimage
from skimage.measure import marching_cubes

from preview import load_rgb
from preview_angle import Camera, cast_shadow, rasterize
from uv_patterns import BITS, BLACK, WHITE, decode, paint_names

GRID = 2**BITS  # paint cells per axis
MIN_CELL_PIXELS = 12  # in a cell and its eight neighbors
MAX_CELL_FIT = 2.0  # pixels
MIN_PAIR_CELLS = 50
MIN_PAIR_INLIERS = 40
MAX_REPROJECTION = 1.5  # pixels
MIN_VIEW_ANGLE = 5  # degrees between the rays that locate a cell
MAX_EDGE_RATIO = 4  # relative to the median mesh edge around it
MIN_COMPONENT = 20  # vertices
VOXEL = 0.015  # model units; the car is about 3.7 long
OUTLINE_VOTES, DEPTH_VOTES = 2, 3  # views needed to declare a voxel empty
DARK = 75  # brightest level of the black-painted car
MIN_GAP_PIXELS = 150
EDGE_COLUMNS = 100  # at each side of the frame, clear of the car and its shadow
BACKDROP_MATCH = 12  # levels
SHADOW_RATIO = 0.85  # brightness relative to the unshadowed floor
FAINT_SHADOW_RATIO = 0.98
BACKDROP_PERCENTILE = 80  # high enough to skip shadows
FOCAL_PER_HEIGHT = 1.63  # of the Paint Shop camera, a first guess that posing refines
THREADS = os.cpu_count()  # NumPy, OpenCV and pycolmap release the GIL


def parallel_map(function, items) -> list:
    with ThreadPoolExecutor(THREADS) as pool:
        return list(pool.map(function, items))


def image_height(captures: Path, view: str) -> int:
    with Image.open(captures / view / f"{WHITE}.png") as image:
        return image.height


def load_view(directory: Path) -> tuple[np.ndarray, np.ndarray]:
    return decode({name: load_rgb(directory / f"{name}.png") for name in paint_names()})


def locate_cells(uv: np.ndarray, valid: np.ndarray) -> np.ndarray:
    """Return the image position of each paint cell's center (NaN if not seen).

    Fits pixel = affine(cell) over each 3x3 block of cells for subpixel accuracy.
    """
    cell = np.floor(uv * GRID).astype(int)
    padded = np.pad(cell, ((1, 1), (1, 1), (0, 0)), constant_values=-GRID)
    padded[1:-1, 1:-1][~valid] = -GRID
    usable = valid.copy()
    for near in (padded[:-2, 1:-1], padded[2:, 1:-1], padded[1:-1, :-2], padded[1:-1, 2:]):
        usable &= np.abs(near - cell).max(axis=2) < 4  # drop panel edges
    y, x = np.nonzero(usable)
    u, v = cell[y, x].T.astype(float)
    index = (v * GRID + u).astype(int)

    def block_sum(weights: np.ndarray) -> np.ndarray:
        grid = np.pad(np.bincount(index, weights, GRID * GRID).reshape(GRID, GRID), 1)
        return sum(grid[1 + a:1 + a + GRID, 1 + b:1 + b + GRID]
                   for a in (-1, 0, 1) for b in (-1, 0, 1)).ravel()

    basis = [np.ones_like(u), u / GRID, v / GRID]  # normalized to keep the fit well conditioned
    pixels = [x + 0.5, y + 0.5]
    normal = np.stack([np.stack([block_sum(a * b) for b in basis], -1) for a in basis], -2)
    target = np.stack([np.stack([block_sum(a * p) for p in pixels], -1) for a in basis], -2)
    squares = np.stack([block_sum(p * p) for p in pixels], -1)
    count = normal[:, 0, 0]
    seen = (np.bincount(index, minlength=GRID * GRID) >= 2) & (count >= MIN_CELL_PIXELS)
    ids = np.flatnonzero(seen)
    ids = ids[np.linalg.cond(normal[ids]) < 1e9]
    fit = np.linalg.solve(normal[ids], target[ids])
    center = np.stack([np.ones(len(ids)), ids % GRID / GRID, ids // GRID / GRID], -1)
    residual = (squares[ids] - np.einsum("nij,nij->nj", fit, target[ids])).sum(axis=1)
    good = np.sqrt(np.maximum(residual, 0) / count[ids]) < MAX_CELL_FIT
    position = np.full((GRID * GRID, 2), np.nan)
    position[ids[good]] = np.einsum("ni,nij->nj", center, fit)[good]
    return position


def solve_poses(captures: Path, views: list[str], cells: np.ndarray, focal: float
                ) -> pycolmap.Reconstruction:
    with tempfile.TemporaryDirectory() as scratch:
        database_path = Path(scratch) / "database.db"
        height, width = np.array(Image.open(captures / views[0] / f"{WHITE}.png")).shape[:2]
        names = [f"{view}/{WHITE}.png" for view in views]
        pycolmap.Database.open(database_path).close()  # import_images needs an existing file
        pycolmap.import_images(
            database_path, captures, camera_mode=pycolmap.CameraMode.SINGLE, image_names=names,
            options={"camera_model": "SIMPLE_PINHOLE",
                     "camera_params": f"{focal},{width / 2},{height / 2}"},
        )
        geometry = pycolmap.TwoViewGeometryOptions()
        geometry.ransac.max_error = 2.0
        with pycolmap.Database.open(database_path) as database:
            image_ids = {image.name: image.image_id for image in database.read_all_images()}
            camera = database.read_all_cameras()[0]
            seen = [np.flatnonzero(np.isfinite(position[:, 0])) for position in cells]
            points = [position[ids] for position, ids in zip(cells, seen)]
            for name, keypoints in zip(names, points):
                database.write_keypoints(image_ids[name], keypoints.astype(np.float32))

            def match(pair: tuple[int, int]):
                a, b = pair
                _, in_a, in_b = np.intersect1d(seen[a], seen[b], return_indices=True)
                if len(in_a) < MIN_PAIR_CELLS:
                    return None
                matches = np.stack([in_a, in_b], 1).astype(np.uint32)
                found = pycolmap.estimate_calibrated_two_view_geometry(
                    camera, points[a], camera, points[b], matches, geometry)
                return (a, b, matches, found) if len(found.inlier_matches) >= MIN_PAIR_INLIERS else None

            for result in parallel_map(match, combinations(range(len(views)), 2)):
                if result:
                    a, b, matches, found = result
                    database.write_matches(image_ids[names[a]], image_ids[names[b]], matches)
                    database.write_two_view_geometry(image_ids[names[a]], image_ids[names[b]], found)
        models = pycolmap.incremental_mapping(database_path, captures, Path(scratch))
    if not models:
        raise RuntimeError("COLMAP could not pose any views")
    model = max(models.values(), key=lambda candidate: candidate.num_reg_images())
    if model.num_reg_images() < len(views):
        raise RuntimeError(f"COLMAP posed only {model.num_reg_images()} of {len(views)} views")
    return model


def align(rotations: np.ndarray, centers: np.ndarray, orbits: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return the rotation and origin that put the orbit pivot at 0 with Z up."""
    axes = rotations[:, 2]
    project = np.eye(3) - axes[:, :, None] * axes[:, None, :]
    pivot = np.linalg.solve(project.sum(0), np.einsum("nij,nj->i", project, centers))
    level = centers[orbits == orbits[0]]
    up = np.linalg.svd(level - level.mean(0))[2][2]
    if up @ -rotations[:, 1].mean(0) < 0:  # image Y points down
        up = -up
    side = np.cross(up, axes[0])
    side /= np.linalg.norm(side)
    return np.stack([side, np.cross(up, side), up]), pivot


def triangulate(cells: np.ndarray, rotations: np.ndarray, centers: np.ndarray, focal: float,
                principal: np.ndarray) -> np.ndarray:
    """Return each cell's 3D position, or NaN where fewer than two views agree."""
    return np.concatenate(parallel_map(
        lambda chunk: triangulate_cells(chunk, rotations, centers, focal, principal),
        np.array_split(cells, THREADS * 4, axis=1)))


def triangulate_cells(cells: np.ndarray, rotations: np.ndarray, centers: np.ndarray, focal: float,
                      principal: np.ndarray) -> np.ndarray:
    seen = np.isfinite(cells[:, :, 0])
    rays = np.concatenate([(np.nan_to_num(cells) - principal) / focal, np.ones((*seen.shape, 1))], 2)
    rays = np.einsum("vji,vnj->vni", rotations, rays)
    rays /= np.linalg.norm(rays, axis=2, keepdims=True)
    project = np.eye(3) - rays[..., None] * rays[..., None, :]
    toward = np.einsum("vnij,vj->vni", project, centers)
    weights = seen.astype(float)
    for _ in range(20):
        normal = np.einsum("vn,vnij->nij", weights, project) + 1e-9 * np.eye(3)
        points = np.linalg.solve(normal, np.einsum("vn,vni->ni", weights, toward)[..., None])[..., 0]
        local = np.einsum("vij,vnj->vni", rotations, points[None] - centers[:, None])
        depth = local[:, :, 2]
        projected = focal * local[:, :, :2] / np.where(depth > 1e-6, depth, np.nan)[..., None] + principal
        error = np.nan_to_num(np.linalg.norm(projected - cells, axis=2), nan=1e6)
        weights = seen / (1 + (error / 0.5) ** 2)
    inlier = seen & (error < MAX_REPROJECTION)
    mean_ray = np.where(inlier[..., None], rays, 0).sum(0)
    mean_ray /= np.maximum(np.linalg.norm(mean_ray, axis=1, keepdims=True), 1e-9)
    spread = np.where(inlier, np.einsum("vni,ni->vn", rays, mean_ray), 1).min(0)
    located = (inlier.sum(0) >= 2) & (spread < np.cos(np.radians(MIN_VIEW_ANGLE / 2)))
    return np.where(located[:, None], points, np.nan)


def connect(points: np.ndarray) -> np.ndarray:
    """Return triangles joining neighboring cells, broken where the surface jumps."""
    grid = points.reshape(GRID, GRID, 3)
    index = np.arange(GRID * GRID).reshape(GRID, GRID)
    corners = [index[:-1, :-1], index[:-1, 1:], index[1:, 1:], index[1:, :-1]]
    a, b, c, d = (corner.ravel() for corner in corners)
    # Split each quad along its shorter diagonal; three known corners give one triangle.
    length_ac = np.linalg.norm(points[a] - points[c], axis=1)
    length_bd = np.linalg.norm(points[b] - points[d], axis=1)
    use_bd = np.isnan(length_ac) | (length_bd < length_ac)
    faces = np.concatenate([
        np.stack([a, b, c], 1)[~use_bd], np.stack([a, c, d], 1)[~use_bd],
        np.stack([a, b, d], 1)[use_bd], np.stack([b, c, d], 1)[use_bd],
    ])
    faces = faces[np.isfinite(points[faces]).all(axis=(1, 2))]

    steps = np.full((4, GRID, GRID), np.nan)
    steps[0, :, 1:] = steps[1, :, :-1] = np.linalg.norm(np.diff(grid, axis=1), axis=2)
    steps[2, 1:] = steps[3, :-1] = np.linalg.norm(np.diff(grid, axis=0), axis=2)
    padded = np.pad(steps, ((0, 0), (2, 2), (2, 2)), constant_values=np.nan)
    around = np.lib.stride_tricks.sliding_window_view(padded, (5, 5), axis=(1, 2))
    around = np.moveaxis(around, 0, 2).reshape(GRID * GRID, -1)
    known = np.isfinite(around).any(axis=1)
    typical = np.full(GRID * GRID, np.nan)
    typical[known] = np.nanmedian(around[known], axis=1)
    longest = np.max([np.linalg.norm(points[faces[:, i]] - points[faces[:, i - 1]], axis=1)
                      for i in range(3)], axis=0)
    return faces[longest < MAX_EDGE_RATIO * np.nanmin(typical[faces], axis=1)]


def drop_fragments(faces: np.ndarray) -> np.ndarray:
    label = np.arange(GRID * GRID)
    while True:
        lowest = label[faces].min(axis=1)
        updated = label.copy()
        np.minimum.at(updated, faces.ravel(), np.repeat(lowest, 3))
        updated = updated[updated]
        if np.array_equal(updated, label):
            break
        label = updated
    size = np.bincount(label[np.unique(faces)], minlength=GRID * GRID)
    return faces[size[label[faces[:, 0]]] >= MIN_COMPONENT]


def orient(faces: np.ndarray, points: np.ndarray, cells: np.ndarray, centers: np.ndarray) -> np.ndarray:
    """Wind each face toward the cameras that saw it."""
    corners = points[faces]
    normal = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    seen = np.isfinite(cells[:, :, 0])
    middle = corners.mean(axis=1)
    votes = np.zeros(len(faces))
    for view, center in zip(seen, centers):
        votes += view[faces].all(axis=1) * np.sign(np.einsum("ni,ni->n", normal, center - middle))
    return np.where((votes < 0)[:, None], faces[:, ::-1], faces)


def write_obj(path: Path, points: np.ndarray, faces: np.ndarray) -> int:
    used = np.unique(faces)
    number = np.zeros(GRID * GRID, int)
    number[used] = np.arange(1, len(used) + 1)
    with path.open("w") as output:
        for x, y, z in points[used]:
            output.write(f"v {x:.6f} {y:.6f} {z:.6f}\n")
        for cell in used:  # OBJ puts V=0 at the bottom of the image
            output.write(f"vt {(cell % GRID + 0.5) / GRID:.6f} {1 - (cell // GRID + 0.5) / GRID:.6f}\n")
        for a, b, c in number[faces]:
            output.write(f"f {a}/{a} {b}/{b} {c}/{c}\n")
    return len(used)


def percentile_ignoring_nan(values: np.ndarray, percent: float) -> np.ndarray:
    """Match np.nanpercentile along axis 0, which loops in Python over every other element."""
    ordered = np.sort(values, axis=0)  # NaNs sort last
    position = (np.isfinite(values).sum(axis=0) - 1) * (percent / 100)
    below, above = (np.take_along_axis(ordered, index.astype(int)[None], 0)[0]
                    for index in (np.floor(position), np.ceil(position)))
    return below + (above - below) * (position - np.floor(position))


def find_outlines(captures: Path, views: list[str], painted: np.ndarray, orbits: np.ndarray
                  ) -> tuple[np.ndarray, dict[str, np.ndarray]]:
    """Return each view's car mask, and the empty backdrop of each orbit.

    A black car is far darker than Paint Shop's backdrop, which does not turn with the car.
    """
    images = np.stack([load_rgb(captures / view / f"{BLACK}.png") for view in views])
    dark = (images.max(axis=3) < DARK) | painted

    def backdrop(orbit: str) -> np.ndarray:
        near_car = np.stack([cv2.dilate(mask.astype(np.uint8), np.ones((9, 9))) for mask in dark[orbits == orbit]])
        clear = np.where(near_car[..., None] > 0, np.nan, images[orbits == orbit])
        known = np.isfinite(clear[..., 0]).sum(axis=0) >= len(clear) / 2
        plate = np.zeros(images.shape[1:], np.float32)
        plate[known] = percentile_ignoring_nan(clear[:, known], BACKDROP_PERCENTILE)
        # The car always hides the middle, but the backdrop changes little along a row.
        # With few views, some floor is shadowed in most of them; it is darker than both frame edges.
        columns = np.arange(plate.shape[1])
        brightness = plate.mean(axis=2)
        edge = np.minimum(np.median(brightness[:, :EDGE_COLUMNS], axis=1),
                          np.median(brightness[:, -EDGE_COLUMNS:], axis=1))
        shadowed = known & (brightness < FAINT_SHADOW_RATIO * edge[:, None])
        shadowed[:, :EDGE_COLUMNS] = shadowed[:, -EDGE_COLUMNS:] = False
        known &= cv2.dilate(shadowed.astype(np.uint8), np.ones((9, 9), np.uint8)) == 0
        for row, row_known in zip(plate, known):
            for channel in range(3):
                row[:, channel] = np.interp(columns, columns[row_known], row[row_known, channel])
        return np.round(plate).astype(np.uint8)

    names = np.unique(orbits)
    backdrops = dict(zip(names, parallel_map(backdrop, names)))

    def outline(view: tuple[np.ndarray, np.ndarray, str]) -> np.ndarray:
        image, mask, orbit = view
        mask = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
        _, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
        car = labels == 1 + np.argmax(stats[1:, cv2.CC_STAT_AREA])
        # Bright details inside the outline are car; only gaps showing the backdrop are not.
        count, holes, stats, _ = cv2.connectedComponentsWithStats((~car).astype(np.uint8), connectivity=4)
        outside = np.unique(np.concatenate([holes[0], holes[-1], holes[:, 0], holes[:, -1]]))
        difference = np.abs(image.astype(int) - backdrops[orbit]).max(axis=2)
        for hole in range(1, count):
            region = holes == hole
            if hole not in outside and (stats[hole, cv2.CC_STAT_AREA] < MIN_GAP_PIXELS
                                        or np.median(difference[region]) > BACKDROP_MATCH):
                car |= region
        return car

    return np.stack(parallel_map(outline, zip(images, dark, orbits))), backdrops


def carve_shell(outlines: np.ndarray, painted: np.ndarray, cameras: list[Camera], points: np.ndarray,
                faces: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Return the voxels that could be car, and the position of their corner.

    Space outside the outlines is empty, and so is space in front of a painted surface.
    Several views must agree, because outlines and mesh depths both contain errors.
    """
    used = points[np.unique(faces)]
    low, high = used.min(0) - 0.12, used.max(0) + 0.12
    shape = np.ceil((high - low) / VOXEL).astype(int)
    centers = low + (np.argwhere(np.ones(shape, bool)) + 0.5) * VOXEL
    outside, in_front = (np.zeros(len(centers), np.uint8) for _ in range(2))

    def vote(view: tuple[np.ndarray, np.ndarray, Camera]) -> tuple[np.ndarray, np.ndarray]:
        outline, paint, camera = view
        empty, front = (np.zeros(len(centers), bool) for _ in range(2))
        surface, _, facing = rasterize(camera, points, faces)
        limit = np.where(paint & facing & np.isfinite(surface), surface - 1.5 * VOXEL, 0)
        near_car = cv2.dilate(outline.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        position, depth = camera.project(centers)
        x, y = np.floor(position).astype(int).T
        framed = (x >= 0) & (x < camera.width) & (y >= 0) & (y < camera.height)
        x, y = x[framed], y[framed]
        empty[framed] = ~near_car[y, x]
        front[framed] = depth[framed] < limit[y, x]
        return empty, front

    for empty, front in parallel_map(vote, zip(outlines, painted, cameras)):
        outside += empty
        in_front += front
    solid = (outside < OUTLINE_VOTES) & (in_front < DEPTH_VOTES)
    return solid.reshape(shape), low


def fit_shadow(volume: np.ndarray, low: np.ndarray, captures: Path, views: list[str], outlines: np.ndarray,
               backdrops: dict[str, np.ndarray], orbits: np.ndarray, cameras: list[Camera],
               lowest: float) -> tuple[float, list[float], list[float]]:
    """Return floor height, camera-relative light slope and shadow color that match the captures."""
    voxels = low + (np.argwhere(volume)[::12] + 0.5) * VOXEL
    chosen = range(0, len(views), 3)
    scale = 16
    targets = []
    ratios = []
    for i in chosen:
        ratio = load_rgb(captures / views[i] / f"{BLACK}.png") / np.maximum(backdrops[orbits[i]].astype(np.float32), 1)
        floor = cv2.erode((~outlines[i]).astype(np.uint8), np.ones((9, 9), np.uint8)) > 0
        shadow = floor & (ratio.mean(axis=2) < SHADOW_RATIO)
        ratios.append(ratio[shadow])
        targets.append((shadow[::scale, ::scale], floor[::scale, ::scale]))

    def score(ground: float, sideways: float, away: float) -> float:
        above = voxels[voxels[:, 2] > ground]
        overlap = total = 0
        for i, (shadow, floor) in zip(chosen, targets):
            cast = cast_shadow(above, ground, (sideways, away), cameras[i])
            position, _ = cameras[i].project(cast)
            x, y = np.floor(position / scale).astype(int).T
            inside = (x >= 0) & (x < floor.shape[1]) & (y >= 0) & (y < floor.shape[0])
            guess = np.zeros(floor.shape, np.uint8)
            guess[y[inside], x[inside]] = 1
            guess = floor & (guess > 0)
            overlap += (guess & shadow).sum()
            total += (guess | shadow).sum()
        return overlap / max(total, 1)

    def best_of(guesses) -> tuple[float, float, float]:
        guesses = list(guesses)
        scores = parallel_map(lambda guess: score(*guess), guesses)
        return guesses[int(np.argmax(scores))]

    best = best_of((g, s, a) for g in np.arange(lowest - 0.12, lowest + 0.01, 0.02)
                for s in np.arange(-1.5, 1.51, 0.25) for a in np.arange(-1.5, 1.51, 0.25))
    for step in (0.5, 0.25):
        best = best_of((best[0] + g * 0.02 * step, best[1] + s * 0.25 * step, best[2] + a * 0.25 * step)
                    for g in (-1, 0, 1) for s in (-1, 0, 1) for a in (-1, 0, 1))
    ground, sideways, away = (float(value) for value in best)
    print(f"shadow overlap {score(*best):.0%}")
    return ground, [sideways, away], np.median(np.concatenate(ratios), axis=0).tolist()


def shell_mesh(volume: np.ndarray, low: np.ndarray, ground: float) -> tuple[np.ndarray, np.ndarray]:
    volume = volume.copy()
    volume[:, :, :max(0, int((ground - low[2]) / VOXEL))] = False
    padded = np.pad(volume, 1).astype(np.float32)
    smooth = ndimage.gaussian_filter(padded, 0.8)
    vertices, faces, _, _ = marching_cubes(smooth, 0.5)
    return low + (vertices - 0.5) * VOXEL, faces


def find_front(points: np.ndarray, default_view: np.ndarray) -> np.ndarray:
    """Return the car's forward direction; Paint Shop's default view shows its front quarter."""
    flat = points[np.isfinite(points[:, 0]), :2]
    axis = np.linalg.svd(flat - flat.mean(0), full_matrices=False)[2][0]
    return np.array([*(axis if axis @ default_view[:2] > 0 else -axis), 0.0])


def write_shell(path: Path, vertices: np.ndarray, faces: np.ndarray) -> None:
    with path.open("w") as output:
        output.writelines(f"v {x:.4f} {y:.4f} {z:.4f}\n" for x, y, z in vertices)
        output.writelines(f"f {a} {b} {c}\n" for a, b, c in faces + 1)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("captures", type=Path, help="multi-view irpaint-capture output directory")
    parser.add_argument("--output", type=Path, required=True, help="directory for the model files")
    parser.add_argument("--focal", type=float, help="initial focal length in pixels")
    args = parser.parse_args()
    try:
        metadata = json.loads((args.captures / "metadata.json").read_text())
        views = [record["view"] for record in metadata["views"]]
        def read(view: str) -> tuple[np.ndarray, np.ndarray]:
            uv, valid = load_view(args.captures / view)
            return valid, locate_cells(uv, valid)

        painted, cells = (np.stack(results) for results in zip(*parallel_map(read, views)))
    except (OSError, KeyError) as error:
        parser.error(f"cannot read captures: {error}")

    focal = args.focal or FOCAL_PER_HEIGHT * image_height(args.captures, views[0])
    model = solve_poses(args.captures, views, cells, focal)
    images = {image.name.split("/")[0]: image for image in model.images.values()}
    camera = next(iter(model.cameras.values()))
    focal, *principal = camera.params
    rotations = np.stack([images[view].cam_from_world().rotation.matrix() for view in views])
    centers = np.stack([images[view].projection_center() for view in views])
    orbits = np.array([view.split("_")[0] for view in views])
    basis, pivot = align(rotations, centers, orbits)
    rotations, centers = rotations @ basis.T, (centers - pivot) @ basis.T
    print(f"posed {len(views)} views, mean error {model.compute_mean_reprojection_error():.2f} px")

    points = triangulate(cells, rotations, centers, focal, np.array(principal))
    faces = orient(drop_fragments(connect(points)), points, cells, centers)
    args.output.mkdir(parents=True, exist_ok=True)
    count = write_obj(args.output / "mesh.obj", points, faces)

    optics = {"width": camera.width, "height": camera.height, "focal": focal, "principal": principal}
    posed = [Camera(optics, rotation, center) for rotation, center in zip(rotations, centers)]
    outlines, backdrops = find_outlines(args.captures, views, painted, orbits)
    volume, low = carve_shell(outlines, painted, posed, points, faces)
    ground, light, shadow = fit_shadow(volume, low, args.captures, views, outlines, backdrops, orbits, posed,
                                       points[np.unique(faces), 2].min())
    shell = shell_mesh(volume, low, ground)
    write_shell(args.output / "shell.obj", *shell)
    for view, outline in zip(views, outlines):
        Image.fromarray(outline).save(args.output / f"outline_{view}.png")
    for orbit, backdrop in backdrops.items():
        Image.fromarray(backdrop).save(args.output / f"backdrop_{orbit}.png")
    cameras = {
        "front": find_front(points[np.unique(faces)], centers[0]).tolist(),
        "ground": ground, "light": light, "shadow": shadow,
        **optics,
        "views": {view: {"rotation": rotation.tolist(), "center": center.tolist()}
                  for view, rotation, center in zip(views, rotations, centers)},
    }
    (args.output / "cameras.json").write_text(json.dumps(cameras, indent=2) + "\n")
    print(f"wrote {args.output / 'mesh.obj'}: {count} vertices, {len(faces)} triangles")
    print(f"wrote {args.output / 'shell.obj'}: {len(shell[1])} triangles")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
