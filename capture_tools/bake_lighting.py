"""Replace a car's captured lighting with averages laid out on its surface.

Every capture of a car is merged into a few textures: how each point of the paint
sheet reflects light, how light varies with the direction a surface faces (one small
map per ring of views, because the light is fixed to the camera), and the color of
the parts a paint doesn't cover. Wheels get sharper textures of their own, from
bake_wheels.py, and the floor shadow is a few blurred shadows of the car's shell,
weighted to match. Views are then drawn from those averages alone, so
the result contains no captured picture.
"""
import os
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from PIL import Image
from scipy.optimize import least_squares

from bake_wheels import View, find_wheels
from preview import GAMMA, load_rgb, to_linear
from preview_angle import SURFACE_TOLERANCE, Camera, CarModel, cast_shadow, fill_gaps, rasterize, sample
from uv_patterns import BLACK, WHITE, decode, paint_names, smooth

SHEET = 1024  # texels per side of the paint-sheet textures
FACINGS = 48  # texels per side of the light maps
MIN_FACING_WEIGHT = 5  # pixels needed to trust a light-map texel
FIT_ROUNDS = 3
DARK, DIM = 0.004, 0.05  # keep ratios stable where a surface or light is nearly black
NORMAL_SMOOTHING = 12
FILL_ROUNDS = 60
SHELL_SPLITS = 2  # halvings of the shell's edges, to about one pixel of a capture
# Glass shows its surroundings, so its captured color changes from view to view.
GLASS_VARIATION = (0.07, 0.11)  # spread of linear brightness at which tinting starts and is complete
GLASS_HEIGHT = (0.64, 0.72)  # share of the car's height, which keeps the tint off the tires
GLASS_SMOOTHING = 25
GLASS_TINT = np.array([0.006, 0.007, 0.009])
GAP = 15  # pixels; holes in an outline up to this wide are closed
HOLE = 41  # wider ones are closed too where the shell is solid around them
# The floor shadow mixes shadows cast straight down and at these slopes from the fitted light.
SHADOW_SLOPES = [(0, 0), (-0.35, 0), (0.35, 0), (0, -0.35), (0, 0.35), (-0.8, 0), (0.8, 0), (0, -0.8), (0, 0.8)]
SHADOW_SOFTNESS = [2.5, 8, 24, 64]  # blurs, in pixels of a capture
SHADOW_SAMPLES = 3000  # floor pixels per view
SHADOW_SCALE = 2  # fit the shadow at half size
EDGE_BLUR = 0.7
WORKERS = min(10, os.cpu_count() or 1)
REMAP_ROW = 1024


def edges(faces: np.ndarray) -> np.ndarray:
    return np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])


def spread(values: np.ndarray, faces: np.ndarray, rounds: int, known: np.ndarray | None = None) -> np.ndarray:
    """Smooth vertex values over the surface, or only fill the unknown ones from their neighbors."""
    pairs = edges(faces)
    start, end = np.concatenate([pairs, pairs[:, ::-1]]).T
    for _ in range(rounds):
        weight = np.ones(len(values)) if known is None else known.astype(float)
        count = np.bincount(start, weight[end], len(values))
        total = np.stack([np.bincount(start, column[end] * weight[end], len(values)) for column in values.T], 1)
        mean = total / np.maximum(count, 1e-9)[:, None]
        if known is None:
            values = (values + mean) / 2
        else:
            new = ~known & (count > 0)
            values, known = np.where(new[:, None], mean, values), known | new
    return values


def outward_normals(vertices: np.ndarray, faces: np.ndarray, rounds: int = 0) -> np.ndarray:
    a, b, c = (vertices[faces[:, i]] for i in range(3))
    normals = np.zeros_like(vertices)
    for i in range(3):
        np.add.at(normals, faces[:, i], np.cross(b - a, c - a))
    if rounds:
        normals = spread(normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12), faces, rounds)
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)
    return normals * np.sign((normals * (vertices - vertices.mean(axis=0))).sum())


def split(vertices: np.ndarray, faces: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Halve every edge, making four triangles of each."""
    unique, index = np.unique(np.sort(edges(faces), axis=1), axis=0, return_inverse=True)
    ab, bc, ca = (index.reshape(-1) + len(vertices)).reshape(3, -1)
    a, b, c = faces.T
    corners = [(a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca)]
    return (np.concatenate([vertices, vertices[unique].mean(axis=1)]),
            np.concatenate([np.stack(corner, 1) for corner in corners]))


def draw_attribute(camera: Camera, vertices: np.ndarray, faces: np.ndarray, values: np.ndarray
                   ) -> tuple[np.ndarray, np.ndarray]:
    """Rasterize three values per vertex. Returns them and the pixels they cover."""
    depth, first, _ = rasterize(camera, vertices, faces, values[:, :2])
    _, last, _ = rasterize(camera, vertices, faces, values[:, 1:])
    return np.dstack([first, last[..., 1:]]).astype(np.float32), np.isfinite(depth)


def ramp(values: np.ndarray, limits: tuple[float, float]) -> np.ndarray:
    return np.clip((values - limits[0]) / (limits[1] - limits[0]), 0, 1)


def look_up(image: np.ndarray, position: np.ndarray, method: int = cv2.INTER_LINEAR) -> np.ndarray:
    """Sample at a list of pixel positions; positions outside the image give 0."""
    padded = np.full((-(-len(position) // REMAP_ROW) * REMAP_ROW, 2), -10.0)
    padded[:len(position)] = position
    values = sample(image, padded.reshape(-1, REMAP_ROW, 2), method)
    return values.reshape(-1, *values.shape[2:])[:len(position)]


def read_texture(texture: np.ndarray, uv: np.ndarray) -> np.ndarray:
    size = len(texture)
    return look_up(texture, np.clip(uv * size, 0.5, size - 0.5))


def splat(uv: np.ndarray, values: np.ndarray, weight: np.ndarray, size: int) -> np.ndarray:
    """Add weighted values to the four nearest texels; the last channel sums the weights."""
    values = np.column_stack([values, np.ones(len(values), np.float32)])
    position = uv * size - 0.5
    low = np.floor(position).astype(int)
    part = position - low
    total = np.zeros((size * size, values.shape[1]), np.float32)
    for dx in (0, 1):
        for dy in (0, 1):
            x, y = np.clip(low + [dx, dy], 0, size - 1).T
            share = weight * np.abs(1 - dx - part[:, 0]) * np.abs(1 - dy - part[:, 1])
            for channel, column in enumerate(values.T):
                total[:, channel] += np.bincount(y * size + x, share * column, size * size)
    return total.reshape(size, size, -1)


def average(total: np.ndarray, least: float = 0) -> np.ndarray:
    weight = np.where(total[..., -1] > least, total[..., -1], 0)
    return fill_gaps(total[..., :-1] * (weight > 0)[..., None], weight)


def fit_shadow(basis: np.ndarray, ratio: np.ndarray) -> np.ndarray:
    """Return, per color, how much light each blurred shadow takes, matched in display brightness."""
    basis = basis.astype(float)

    def channel(color: np.ndarray) -> np.ndarray:
        target = np.clip(color, 0.01, 1.05) ** (1 / GAMMA)

        def drawn(weights: np.ndarray) -> np.ndarray:
            return np.exp(-basis @ weights / GAMMA)

        return least_squares(lambda weights: drawn(weights) - target, np.full(basis.shape[1], 0.02),
                             jac=lambda weights: -basis * (drawn(weights) / GAMMA)[:, None], bounds=(0, np.inf)).x

    return np.stack([channel(column) for column in ratio.T], axis=1)


class LightingBaker:
    def __init__(self, model: CarModel):
        self.model = model
        self.views = list(model.info["views"])
        self.rings = sorted({ring_of(view) for view in self.views})
        self.normals = outward_normals(model.vertices, model.faces, NORMAL_SMOOTHING)
        vertices, faces = model.shell_vertices, model.shell_faces
        for _ in range(SHELL_SPLITS):
            vertices, faces = split(vertices, faces)
        self.shell, self.shell_faces = vertices, faces
        self.shell_normals = outward_normals(vertices, faces)

    def camera(self, name: str, scale: int = 1) -> Camera:
        view, info = self.model.info["views"][name], self.model.info
        if scale != 1:
            info = {**info, "focal": info["focal"] / scale, "principal": [p / scale for p in info["principal"]],
                    "width": info["width"] // scale, "height": info["height"] // scale}
        return Camera(info, view["rotation"], view["center"])

    def outline(self, name: str) -> np.ndarray:
        with Image.open(self.model.directory / f"outline_{name}.png") as image:
            return np.array(image).astype(np.uint8)

    def facing(self, camera: Camera) -> np.ndarray:
        """Return where in a light map each pixel's surface lies: sideways and up, as seen by the camera."""
        normal, covered = draw_attribute(camera, self.model.vertices, self.model.faces, self.normals)
        weight = covered.astype(np.float32)
        normal = fill_gaps(normal * weight[..., None], weight)
        normal /= np.maximum(np.linalg.norm(normal, axis=-1, keepdims=True), 1e-6)
        away = -camera.center[:2] / np.linalg.norm(camera.center[:2])
        return np.dstack([normal[..., :2] @ [away[1], -away[0]], normal[..., 2]]).astype(np.float32) / 2 + 0.5

    def shadows(self, camera: Camera, scale: int = 1) -> np.ndarray:
        """Return the floor shadow of the shell for every slope and softness, stacked per pixel."""
        ground = self.model.info["ground"]
        above = self.model.shell_vertices[:, 2] > ground
        faces = (np.cumsum(above) - 1)[self.model.shell_faces[above[self.model.shell_faces].all(axis=1)]]
        floor = camera.rays()[..., 2] < 0
        masks = []
        for slope in [np.zeros(2), *(np.array(self.model.info["light"]) + SHADOW_SLOPES)]:
            depth, _, _ = rasterize(camera, cast_shadow(self.model.shell_vertices[above], ground, slope, camera), faces)
            mask = np.isfinite(depth).astype(np.float32)
            masks += [cv2.GaussianBlur(mask, (0, 0), blur / scale) * floor for blur in SHADOW_SOFTNESS]
        return np.stack(masks, -1).astype(np.float32)

    def shadow_samples(self, name: str, captured: np.ndarray, valid: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Return the shadows at some floor pixels, and how much light the capture kept there."""
        camera = self.camera(name, SHADOW_SCALE)
        size = (camera.width, camera.height)
        car = cv2.dilate(self.outline(name) | valid.astype(np.uint8), np.ones((5, 5), np.uint8))
        basis = self.shadows(camera, SHADOW_SCALE)
        floor = (cv2.resize(car.astype(np.float32), size, interpolation=cv2.INTER_AREA) == 0) & (basis.max(axis=2) > 0.02)
        chosen = np.random.default_rng(0).permutation(np.flatnonzero(floor))[:SHADOW_SAMPLES]
        ratio = captured / np.maximum(self.model.scene(self.camera(name)), 1e-3)
        ratio = cv2.resize(ratio.astype(np.float32), size, interpolation=cv2.INTER_AREA)
        return basis.reshape(-1, basis.shape[-1])[chosen], ratio.reshape(-1, 3)[chosen]

    def measure(self, name: str) -> tuple[dict, np.ndarray, View, tuple[np.ndarray, np.ndarray]]:
        """Read one view: its painted pixels, weighted color sums for the shell, trim and shadow."""
        captures = {paint: load_rgb(self.model.captures / name / f"{paint}.png") for paint in paint_names()}
        uv, valid = decode(captures)
        uv = smooth(uv, valid).astype(np.float32)
        camera = self.camera(name)
        white, black = to_linear(captures[WHITE]), to_linear(captures[BLACK])

        # Views that see a surface closely and squarely count for more.
        across, down = (cv2.Sobel(uv, cv2.CV_32F, *axis, scale=1 / 8) for axis in ((1, 0), (0, 1)))
        texels = np.abs(across[..., 0] * down[..., 1] - across[..., 1] * down[..., 0]) * 2048**2
        painted = {
            "ring": ring_of(name), "uv": uv[valid], "facing": self.facing(camera)[valid],
            "weight": (1 / (1 + texels[valid]) ** 1.5).astype(np.float32),
            "light": np.concatenate([black[valid], np.maximum(white - black, 0)[valid]], 1),
        }

        depth, _, _ = self.model.surfaces(camera)
        position, distance = camera.project(self.shell)
        position = np.nan_to_num(position, nan=-10)
        depth = np.where(np.isfinite(depth), depth, 1e6).astype(np.float32)
        kernel = np.ones((3, 3), np.uint8)
        unpainted = cv2.erode(self.outline(name), kernel) & (cv2.dilate(valid.astype(np.uint8), kernel) == 0)
        visible = ((np.abs(look_up(depth, position, cv2.INTER_NEAREST) - distance) < SURFACE_TOLERANCE)
                   & (look_up(unpainted.astype(np.uint8), position, cv2.INTER_NEAREST) > 0))
        toward = camera.center - self.shell
        toward /= np.linalg.norm(toward, axis=1, keepdims=True)
        squarely = np.clip((self.shell_normals * toward).sum(axis=1), 0, 1)
        color = look_up(white, position)
        gray = color.mean(axis=1, keepdims=True)
        sharp = visible * (squarely**10 + 1e-4)
        broad = visible * (squarely + 1e-4)
        sums = np.column_stack([color * sharp[:, None], sharp, gray[:, 0] * broad, gray[:, 0] ** 2 * broad, broad])
        shadow = self.shadow_samples(name, (white + black) / 2, valid)
        return painted, sums.astype(np.float32), View(camera, white, unpainted), shadow

    def shell_colors(self, sums: np.ndarray) -> np.ndarray:
        known = sums[:, 3] > 0
        color = sums[:, :3] / np.maximum(sums[:, 3:4], 1e-12)
        mean, square = (sums[:, 4:6] / np.maximum(sums[:, 6:], 1e-12)).T
        variation = np.sqrt(np.maximum(square - mean**2, 0))
        both = spread(np.column_stack([color, variation]), self.shell_faces, FILL_ROUNDS, known)
        variation = spread(both[:, 3:], self.shell_faces, GLASS_SMOOTHING)
        ground = self.model.info["ground"]
        height = (self.shell[:, 2:] - ground) / (self.shell[:, 2].max() - ground)
        glass = ramp(variation, GLASS_VARIATION) * ramp(height, GLASS_HEIGHT)
        return both[:, :3] * (1 - glass) + GLASS_TINT * glass

    def sum_light_map(self, ring: str) -> np.ndarray:
        return sum(splat(view["facing"], view["light"] / (read_texture(self.sheet, view["uv"]) + DARK),
                         np.ones(len(view["uv"])), FACINGS) for view in self.painted if view["ring"] == ring)

    def sum_sheet(self, ring: str) -> np.ndarray:
        total = 0
        for view in self.painted:
            if view["ring"] == ring:
                light = read_texture(self.light_maps[ring], view["facing"]) if self.light_maps else 0 * view["light"] + 1
                total = total + splat(view["uv"], view["light"] / (light + DIM),
                                      view["weight"] * np.minimum(light.mean(axis=1), 1), SHEET)
        return total

    def fit(self) -> None:
        """Average the captures into textures."""
        self.painted, sums, trim, shadows = [], 0, [], []
        with ProcessPoolExecutor(WORKERS) as pool:
            for painted, shell, view, shadow in pool.map(self.measure, self.views):
                self.painted.append(painted)
                sums = sums + shell
                trim.append(view)
                shadows.append(shadow)
        self.shadow_weights = fit_shadow(*(np.concatenate(parts) for parts in zip(*shadows)))
        self.shell_color = self.shell_colors(sums)
        self.wheels = find_wheels(trim, self.model.info, self.model.shell_vertices)
        del trim
        self.light_maps = {}
        for round in range(FIT_ROUNDS + 1):
            # Workers are started for each step so that they see its textures.
            with ProcessPoolExecutor(WORKERS) as pool:
                self.sheet = average(sum(pool.map(self.sum_sheet, self.rings)))
            if round < FIT_ROUNDS:
                with ProcessPoolExecutor(WORKERS) as pool:
                    self.light_maps = {
                        ring: average(cv2.GaussianBlur(total, (0, 0), 0.7), MIN_FACING_WEIGHT)
                        for ring, total in zip(self.rings, pool.map(self.sum_light_map, self.rings))}
        self.painted = []

    def draw(self, name: str, uv: np.ndarray, valid: np.ndarray) -> dict[str, np.ndarray]:
        """Draw the car in white and in black from the textures. uv says where each painted pixel lies."""
        camera = self.camera(name)
        color, covered = draw_attribute(camera, self.shell, self.shell_faces, self.shell_color)
        weight = covered.astype(np.float32)
        color = fill_gaps(color * weight[..., None], weight)
        seen = self.outline(name) | valid.astype(np.uint8)
        closed, filled = (cv2.morphologyEx(seen, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (n, n)))
                          for n in (GAP, HOLE))
        solid = cv2.erode(covered.astype(np.uint8), np.ones((5, 5), np.uint8))
        car = (seen > 0) | (closed > 0) & covered | (filled & solid > 0)
        cover = cv2.GaussianBlur(car.astype(np.float32), (0, 0), EDGE_BLUR)[..., None]
        depth, _, _ = self.model.surfaces(camera)
        for wheel in self.wheels:
            wheel.draw(camera, color, car & ~valid, depth)
        backdrop = self.model.scene(camera) * np.exp(-self.shadows(camera) @ self.shadow_weights)

        light = (read_texture(self.sheet, uv[valid])
                 * (read_texture(self.light_maps[ring_of(name)], self.facing(camera)[valid]) + DIM))
        images = {}
        for paint, painted in ((WHITE, light[:, :3] + light[:, 3:]), (BLACK, light[:, :3])):
            image = color.copy()
            image[valid] = painted
            image = image * cover + backdrop * (1 - cover)
            images[paint] = np.clip(np.round(image ** (1 / GAMMA) * 255), 0, 255).astype(np.uint8)
        return images


def ring_of(view: str) -> str:
    return view.split("_")[0]
