#!/usr/bin/env python3
"""Preview a livery on a car from any angle, using a model from build_mesh.py.

Painted surfaces sample the livery through the mesh and take their lighting from
the nearest captured views. Glass, tires and trim are projected from those views
onto a closed shell of the car. The backdrop and light stay fixed to the camera,
as they do in Paint Shop.
"""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

from preview import GAMMA, TEXTURE_BLUR, load_rgb, render, to_linear
from uv_patterns import BLACK, WHITE, paint_names

SOURCES = 4  # captured views blended into each preview
SURFACE_TOLERANCE = 0.03  # model units (the camera orbits at about 4)
SHELL_CLEARANCE = 0.08  # how far the shell may sit in front of the mesh
SHADOW_BLUR = 2.5  # pixels
FRAME_MARGIN = 20  # pixels kept free around the car


def load_obj(path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray | None]:
    """Return vertices, triangles and, if present, UVs with their origin at the top left."""
    rows: dict[str, list] = {"v": [], "vt": [], "f": []}
    with path.open() as lines:
        for line in lines:
            kind, *values = line.split()
            rows[kind].append([value.split("/")[0] for value in values])
    uv = np.array(rows["vt"], float) * [1, -1] + [0, 1] if rows["vt"] else None
    return np.array(rows["v"], float), np.array(rows["f"], int) - 1, uv


class Camera:
    def __init__(self, model: dict, rotation: np.ndarray, center: np.ndarray):
        self.rotation, self.center = np.array(rotation), np.array(center)
        self.focal, self.principal = model["focal"], np.array(model["principal"])
        self.width, self.height = model["width"], model["height"]

    def project(self, points: np.ndarray, at_infinity: np.ndarray | bool = False
                ) -> tuple[np.ndarray, np.ndarray]:
        offset = np.where(np.asarray(at_infinity)[..., None], 0, self.center)
        local = (points - offset) @ self.rotation.T
        depth = local[..., 2]
        safe = np.where(depth > 1e-6, depth, np.nan)
        return self.focal * local[..., :2] / safe[..., None] + self.principal, depth

    def rays(self) -> np.ndarray:
        """World-space direction of every pixel, with unit depth."""
        y, x = np.mgrid[:self.height, :self.width] + 0.5
        local = np.stack([(x - self.principal[0]) / self.focal,
                          (y - self.principal[1]) / self.focal, np.ones_like(x)], -1)
        return local @ self.rotation


def rasterize(camera: Camera, vertices: np.ndarray, faces: np.ndarray, uv: np.ndarray | None = None
              ) -> tuple[np.ndarray, np.ndarray | None, np.ndarray]:
    """Return each pixel's nearest surface depth (inf if none), its UV and if it faces the camera."""
    screen, depth = camera.project(vertices)
    faces = faces[(depth[faces] > 1e-3).all(axis=1)]
    a, b, c = (screen[faces[:, i]] for i in range(3))
    low = np.maximum(np.ceil(np.minimum(np.minimum(a, b), c) - 0.501).astype(int), 0)
    high = np.minimum(np.floor(np.maximum(np.maximum(a, b), c) - 0.499).astype(int),
                      [camera.width - 1, camera.height - 1])
    size = np.maximum(high - low + 1, 0)
    count = size[:, 0] * size[:, 1]
    # One candidate per pixel of every triangle's bounding box.
    face = np.repeat(np.arange(len(faces)), count)
    offset = np.arange(count.sum()) - np.repeat(np.cumsum(count) - count, count)
    x = low[face, 0] + offset % size[face, 0]
    y = low[face, 1] + offset // size[face, 0]
    a, b, c = a[face], b[face], c[face]
    pixel = np.stack([x + 0.5, y + 0.5], 1)

    def cross(p: np.ndarray, q: np.ndarray) -> np.ndarray:
        return p[:, 0] * q[:, 1] - p[:, 1] * q[:, 0]

    area = cross(b - a, c - a)
    area[np.abs(area) < 1e-9] = np.inf
    second, third = cross(pixel - a, c - a) / area, cross(b - a, pixel - a) / area
    weights = np.stack([1 - second - third, second, third], 1)
    inside = (weights[:, 0] >= -1e-6) & (second >= -1e-6) & (third >= -1e-6) & np.isfinite(area)
    face, x, y = face[inside], x[inside], y[inside]
    weights = weights[inside] / depth[faces[face]]
    inverse = weights.sum(axis=1)
    order = np.argsort(inverse)  # the nearest surface is written last
    x, y = x[order], y[order]
    nearest = np.full((camera.height, camera.width), np.inf)
    nearest[y, x] = 1 / inverse[order]
    facing = np.zeros(nearest.shape, bool)
    facing[y, x] = (area[inside] < 0)[order]
    if uv is None:
        return nearest, None, facing
    surface_uv = np.zeros((camera.height, camera.width, 2), np.float32)
    surface_uv[y, x] = (np.einsum("ni,nij->nj", weights, uv[faces[face]]) / inverse[:, None])[order]
    return nearest, surface_uv, facing


def sample(image: np.ndarray, position: np.ndarray, method: int = cv2.INTER_LINEAR) -> np.ndarray:
    position = np.nan_to_num(position, nan=-10).astype(np.float32) - 0.5
    return cv2.remap(image, position[..., 0], position[..., 1], method, borderValue=0)


def fill_gaps(image: np.ndarray, weight: np.ndarray) -> np.ndarray:
    """Normalize a weighted sum, filling unweighted pixels from their surroundings."""
    height, width = weight.shape
    if min(height, width) > 1:
        half = (max(1, width // 2), max(1, height // 2))
        known = (weight > 0).astype(np.float32)
        total = image / np.where(weight > 0, weight, 1)[..., None]
        coarse = fill_gaps(cv2.resize(total, half, interpolation=cv2.INTER_AREA),
                           cv2.resize(known, half, interpolation=cv2.INTER_AREA))
        return np.where(known[..., None] > 0, total, cv2.resize(coarse, (width, height)))
    return image / np.where(weight > 0, weight, 1)[..., None]


def cast_shadow(points: np.ndarray, ground: float, light: tuple[float, float], camera: Camera) -> np.ndarray:
    """Drop points onto the floor along the light, whose slope is relative to the camera."""
    away = -camera.center[:2] / np.linalg.norm(camera.center[:2])
    sideways = np.array([away[1], -away[0]])
    slope = light[0] * sideways + light[1] * away
    height = points[:, 2] - ground
    return np.column_stack([points[:, :2] + height[:, None] * slope, np.full(len(points), ground)])


def orbit_camera(model: dict, azimuth: float, elevation: float, car: np.ndarray) -> Camera:
    """Place a camera around the car: azimuth 0 is the front, 90 the car's right side.

    It keeps the captured distance unless the car's points need more room to fit.
    """
    front = np.array(model["front"])
    right = np.cross(front, [0, 0, 1])
    turn, rise = np.radians([azimuth, elevation])
    outward = np.cos(rise) * (np.cos(turn) * front + np.sin(turn) * right) + [0, 0, np.sin(rise)]
    side = np.sin(turn) * front - np.cos(turn) * right
    distance = np.mean([np.linalg.norm(view["center"]) for view in model["views"].values()])
    rotation = np.stack([side, np.cross(-outward, side), -outward])
    while True:
        camera = Camera(model, rotation, outward * distance)
        position, _ = camera.project(car)
        if ((position > FRAME_MARGIN) & (position < [camera.width - FRAME_MARGIN, camera.height - FRAME_MARGIN])).all():
            return camera
        distance *= 1.02


class CarModel:
    def __init__(self, directory: Path, captures: Path):
        self.info = json.loads((directory / "cameras.json").read_text())
        self.directory, self.captures = directory, captures
        self.vertices, self.faces, self.uv = load_obj(directory / "mesh.obj")
        self.shell_vertices, self.shell_faces, _ = load_obj(directory / "shell.obj")

    def surfaces(self, camera: Camera) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Return car depth, which pixels are mesh rather than shell, and mesh UVs."""
        mesh_depth, uv, facing = rasterize(camera, self.vertices, self.faces, self.uv)
        shell_depth, _, _ = rasterize(camera, self.shell_vertices, self.shell_faces)
        # The shell sits slightly outside the mesh. The back of a panel only shows through a hole.
        on_mesh = np.isfinite(mesh_depth) & (facing & (mesh_depth < shell_depth + SHELL_CLEARANCE)
                                             | ~np.isfinite(shell_depth))
        return np.where(on_mesh, mesh_depth, shell_depth), on_mesh, uv

    def scene(self, camera: Camera) -> np.ndarray:
        """Return the scene without the car or its shadow, in linear light."""
        def elevation(center: np.ndarray) -> float:
            return np.degrees(np.arcsin(center[2] / np.linalg.norm(center)))

        orbits = {name.split("_")[0]: view for name, view in reversed(self.info["views"].items())}
        heights = {orbit: elevation(np.array(view["center"])) for orbit, view in orbits.items()}
        target = elevation(camera.center)
        below = max((o for o in orbits if heights[o] <= target), key=heights.get, default=None)
        above = min((o for o in orbits if heights[o] > target), key=heights.get, default=None)
        if below is None or above is None:
            shares = {below or above: 1.0}
        else:
            share = (target - heights[below]) / (heights[above] - heights[below])
            shares = {below: 1 - share, above: share}

        rays = camera.rays()
        with np.errstate(divide="ignore"):
            distance = (self.info["ground"] - camera.center[2]) / rays[..., 2]
        sky = (distance <= 0) | (distance > 1e4)
        points = np.where(sky[..., None], rays, rays * np.where(sky, 0, distance)[..., None] + camera.center)
        shape = (camera.height, camera.width)
        total, weight = np.zeros((*shape, 3), np.float32), np.zeros(shape, np.float32)
        for orbit, share in shares.items():
            view = orbits[orbit]
            center = np.array(view["center"])
            turn = np.arctan2(*camera.center[1::-1]) - np.arctan2(*center[1::-1])
            spin = np.array([[np.cos(turn), -np.sin(turn), 0], [np.sin(turn), np.cos(turn), 0], [0, 0, 1]])
            source = Camera(self.info, np.array(view["rotation"]) @ spin.T, spin @ center)
            position, _ = source.project(points, sky)
            plate = to_linear(load_rgb(self.directory / f"backdrop_{orbit}.png"))
            # Beyond the frame, the plate's edge continues.
            position = np.clip(np.nan_to_num(position), 0.5, [source.width - 0.5, source.height - 0.5])
            total += sample(plate, position) * share
            weight += share
        return total / weight[..., None]

    def backdrop(self, camera: Camera) -> np.ndarray:
        """Return the scene without the car, in linear light."""
        sky = camera.rays()[..., 2] >= 0
        above_floor = self.shell_vertices[self.shell_vertices[:, 2] > self.info["ground"]]
        lookup = np.cumsum(self.shell_vertices[:, 2] > self.info["ground"]) - 1
        solid = self.shell_faces[(self.shell_vertices[self.shell_faces, 2] > self.info["ground"]).all(axis=1)]
        shadow_points = cast_shadow(above_floor, self.info["ground"], self.info["light"], camera)
        depth, _, _ = rasterize(camera, shadow_points, lookup[solid])
        shadow = cv2.GaussianBlur((np.isfinite(depth) & ~sky).astype(np.float32), (0, 0), SHADOW_BLUR)
        return self.scene(camera) * (1 - shadow[..., None] * (1 - np.array(self.info["shadow"]) ** GAMMA))

    def nearest_views(self, camera: Camera) -> list[tuple[str, float]]:
        """Return the closest captured views with weights that fade to zero with angle."""
        outward = camera.center / np.linalg.norm(camera.center)
        angles = {}
        for name, view in self.info["views"].items():
            center = np.array(view["center"])
            angles[name] = np.degrees(np.arccos(np.clip(outward @ center / np.linalg.norm(center), -1, 1)))
        ranked = sorted(angles, key=angles.get)[:SOURCES + 1]
        limit = angles[ranked[-1]]
        return [(name, (1 - angles[name] / limit) ** 2 / (angles[name] + 0.1) + 1e-4)
                for name in ranked[:SOURCES]]

    def render(self, livery: np.ndarray, camera: Camera) -> np.ndarray:
        depth, on_mesh, uv = self.surfaces(camera)
        on_car = np.isfinite(depth)
        points = camera.rays() * np.where(on_car, depth, 1)[..., None] + camera.center

        shape = (camera.height, camera.width)
        light, shade, other = (np.zeros((*shape, 3), np.float32) for _ in range(3))
        painted, seen, unpainted = (np.zeros(shape, np.float32) for _ in range(3))
        for name, weight in self.nearest_views(camera):
            view = self.info["views"][name]
            source = Camera(self.info, view["rotation"], view["center"])
            captures = {paint: load_rgb(self.captures / name / f"{paint}.png") for paint in paint_names()}
            appearance, valid = render(livery, captures)
            with Image.open(self.directory / f"outline_{name}.png") as image:
                outline = cv2.erode(np.array(image).astype(np.uint8), np.ones((3, 3), np.uint8))
            source_depth, _, _ = self.surfaces(source)
            position, distance = source.project(points)
            source_depth = np.where(np.isfinite(source_depth), source_depth, 1e6).astype(np.float32)
            visible = (on_car & (sample(outline, position, cv2.INTER_NEAREST) > 0)
                       & (np.abs(sample(source_depth, position, cv2.INTER_NEAREST) - distance) < SURFACE_TOLERANCE))
            is_paint = visible & on_mesh & (sample(valid.astype(np.uint8), position, cv2.INTER_NEAREST) > 0)
            light += sample(to_linear(captures[WHITE]), position) * (weight * is_paint)[..., None]
            shade += sample(to_linear(captures[BLACK]), position) * (weight * is_paint)[..., None]
            painted += weight * is_paint
            seen += weight * visible
            # Details off the mesh are only roughly placed, so blending views would ghost.
            other += sample(to_linear(appearance), position) * (weight**4 * visible)[..., None]
            unpainted += weight**4 * visible

        use_paint = on_mesh & (painted >= seen / 2)
        light, shade = fill_gaps(light, painted), fill_gaps(shade, painted)
        size = np.array([livery.shape[1], livery.shape[0]])
        texture = cv2.GaussianBlur(to_linear(livery), (0, 0), TEXTURE_BLUR * size[0] / 2048)
        paint = cv2.remap(texture, *np.moveaxis((uv * size - 0.5).astype(np.float32), 2, 0),
                          cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        car = np.where(use_paint[..., None], shade + np.maximum(light - shade, 0) * paint,
                       fill_gaps(other, unpainted))
        color = np.where(on_car[..., None], car, self.backdrop(camera))
        return np.clip(np.round(color ** (1 / GAMMA) * 255), 0, 255).astype(np.uint8)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("livery", type=Path, help="livery image, normally a car_<id>.tga")
    parser.add_argument("--model", type=Path, required=True, help="build_mesh.py output directory")
    parser.add_argument("--captures", type=Path, required=True, help="captures the model was built from")
    parser.add_argument("--azimuth", type=float, default=45,
                        help="degrees around the car: 0 front, 90 its right side, 180 rear (default: 45)")
    parser.add_argument("--elevation", type=float, default=15,
                        help="degrees above the horizon, 0 to 80 (default: 15)")
    parser.add_argument("--output", type=Path, required=True, help="preview image to write")
    args = parser.parse_args()
    if not 0 <= args.elevation <= 80:
        parser.error("--elevation must be between 0 and 80")
    try:
        livery = load_rgb(args.livery)
        model = CarModel(args.model, args.captures)
        preview = model.render(livery, orbit_camera(model.info, args.azimuth, args.elevation,
                                                     model.shell_vertices))
    except OSError as error:
        parser.error(str(error))
    try:
        Image.fromarray(preview).save(args.output)
    except (OSError, ValueError) as error:
        parser.error(f"cannot write {args.output}: {error}")
    print(f"wrote {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
