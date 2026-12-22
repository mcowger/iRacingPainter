"""Rebuild each wheel's outer face as one sharp texture on a turned (lathe-like) surface.

The car's shell is too bumpy for lettering and spokes from different views to line up.
A wheel is simple, though: its depth depends only on the distance from its axle. Fitting
that profile until the views agree lines them up, and the median view then drops glare.
"""
from dataclasses import dataclass

import cv2
import numpy as np
from scipy.optimize import minimize

from preview import GAMMA
from preview_angle import Camera, sample

RADII = np.arange(0.27, 0.36, 0.005)  # wheel radius candidates, as shares of the car's height
RINGS, SPOKES = 48, 256  # samples along the radius and around the wheel while fitting
TEXTURE = 320  # texels across a wheel
MIN_FACING = 0.6  # cosine between a wheel's axle and the views it is read from
DEPTHS = np.linspace(-0.4, 0.16, 57)  # profile candidates, in wheel radii; positive is outward
DEPTH_CHANGE_COST = 0.02
EDGE = 0.985  # share of the radius that is drawn
MIN_DRAWN_FACING = (0.12, 0.25)  # a wheel seen more edge-on than this fades out


@dataclass
class View:
    camera: Camera
    image: np.ndarray  # linear light
    unpainted: np.ndarray  # pixels of the car that a paint doesn't cover


@dataclass
class Wheel:
    center: np.ndarray
    axle: np.ndarray  # points away from the car
    radius: float
    profile: np.ndarray  # depth along the axle at RINGS distances from it, in radii
    texture: np.ndarray | None = None

    def axes(self) -> tuple[np.ndarray, np.ndarray]:
        across = np.cross([0, 0, 1], self.axle)
        across /= np.linalg.norm(across)
        return across, np.cross(self.axle, across)

    def depth(self, distance: np.ndarray) -> np.ndarray:
        return np.interp(distance, (np.arange(RINGS) + 0.5) / RINGS, self.profile)

    def points(self, x: np.ndarray, y: np.ndarray, shift: float = 0) -> np.ndarray:
        """World positions of points on the face, given in radii from the center."""
        across, up = self.axes()
        depth = self.depth(np.hypot(x, y)) + shift
        return self.center + self.radius * (x[..., None] * across + y[..., None] * up + depth[..., None] * self.axle)

    def facing(self, camera: Camera) -> float:
        toward = camera.center - self.center
        return float(toward @ self.axle / np.linalg.norm(toward))

    def draw(self, camera: Camera, image: np.ndarray, allowed: np.ndarray, depth: np.ndarray) -> None:
        """Draw the face over the allowed pixels of a linear image, unless the car is well in front."""
        low, high = MIN_DRAWN_FACING
        strength = np.clip((self.facing(camera) - low) / (high - low), 0, 1)
        if strength == 0:
            return
        rays = camera.rays()
        across, up = self.axes()
        slope = rays @ self.axle
        slope = np.where(np.abs(slope) < 1e-6, 1e-6, slope)
        surface = np.zeros(slope.shape)
        for _ in range(12):  # settles where the ray meets the profile
            distance = ((self.center - camera.center) @ self.axle + surface * self.radius) / slope
            offset = rays * distance[..., None] + camera.center - self.center
            x, y = offset @ across / self.radius, offset @ up / self.radius
            surface = (surface + self.depth(np.hypot(x, y))) / 2
        ring = np.hypot(x, y)
        # The shell lies over the whole wheel, so compare with the outer face: the rim is recessed behind it.
        face = ((self.center - camera.center) @ self.axle) / slope
        seen = allowed & (distance > 0) & (ring < 1) & (depth > face - 0.3 * self.radius)
        color = sample(self.texture, np.dstack([(x + 1) / 2, (1 - y) / 2]) * TEXTURE)
        share = strength * np.clip((1 - ring) / (1 - EDGE), 0, 1) * seen
        image += share[..., None].astype(np.float32) * (color - image)


def polar() -> tuple[np.ndarray, np.ndarray]:
    ring, angle = np.meshgrid((np.arange(RINGS) + 0.5) / RINGS, np.arange(SPOKES) * 2 * np.pi / SPOKES, indexing="ij")
    return ring * np.cos(angle), ring * np.sin(angle)


def read(view: View, points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    position, _ = view.camera.project(points)
    known = sample(view.unpainted.astype(np.float32), position) > 0.99
    return sample(view.image, position), known


def disagreement(wheel: Wheel, views: list[View], shift: float = 0) -> np.ndarray:
    """Return how much the views differ at each ring: 0 when they match, about 1 when unrelated."""
    points = wheel.points(*polar(), shift)
    details, masks = [], []
    for view in views:
        color, known = read(view, points)
        # Compare detail rather than brightness, which changes with the direction of view.
        gray = color.mean(axis=2) ** (1 / GAMMA)
        weight = known.astype(np.float32)
        wrapped = [np.hstack([a[:, -24:], a, a[:, :24]]) for a in (gray * weight, weight)]
        total, count = (cv2.GaussianBlur(a, (0, 0), 6)[:, 24:-24] for a in wrapped)
        details.append(np.where(known, gray - total / np.maximum(count, 1e-6), 0))
        masks.append(weight * max(wheel.facing(view.camera), 0) ** 2)
    detail, weight = np.array(details), np.array(masks)
    count = weight.sum(axis=0)
    mean = (detail * weight).sum(axis=0) / np.maximum(count, 1e-6)
    spread = (weight * (detail - mean) ** 2).sum(axis=(0, 2))
    return spread / np.maximum((weight * detail**2).sum(axis=(0, 2)), 1e-3)


def locate(views: list[View], front: np.ndarray, side: np.ndarray, ground: float, height: float,
           offset: float, span: tuple[float, float]) -> Wheel:
    """Find the disc on the ground that a paint doesn't cover, with paint around its top."""
    view = max(views, key=lambda v: v.camera.center @ side / np.linalg.norm(v.camera.center))
    angle = np.linspace(0, 2 * np.pi, 96, endpoint=False)
    arch = (np.sin(angle) > 0.2)
    best, found = -np.inf, None
    for radius in RADII * height:
        for along in np.arange(*span, 0.008):
            wheel = Wheel(front * along + side * offset + [0, 0, ground + radius], side, radius, np.zeros(RINGS))
            rings = np.array([0.3, 0.5, 0.7, 0.8, 0.9, 0.96, 1.12, 1.18])[:, None]
            position, _ = view.camera.project(wheel.points(rings * np.cos(angle), rings * np.sin(angle)))
            free = sample(view.unpainted.astype(np.float32), position)
            score = free[:6].mean() - free[6:, arch].mean() + 0.3 * radius / height
            if score > best:
                best, found = score, wheel
    return found


def align(wheel: Wheel, views: list[View]) -> Wheel:
    """Move and tilt the wheel, then shape its profile, until the views agree."""
    def moved(change: np.ndarray, base: Wheel = wheel) -> Wheel:
        across, up = base.axes()
        axle = base.axle + change[1] / 10 * across + change[2] / 10 * up
        return Wheel(base.center + change[0] / 10 * base.radius * base.axle, axle / np.linalg.norm(axle),
                     base.radius, base.profile)

    weights = np.arange(RINGS) + 0.5

    def cost(change: np.ndarray, base: Wheel) -> float:
        return float(np.average(disagreement(moved(change, base), views), weights=weights) + 0.002 * (change[1:]**2).sum())

    for _ in range(2):
        starts = [np.array([offset, 0, 0]) for offset in np.linspace(-3, 3, 25)]
        start = min(starts, key=lambda change: cost(change, wheel))
        simplex = start + np.vstack([np.zeros(3), np.diag([0.3, 0.3, 0.3])])
        result = minimize(cost, start, (wheel,), "Nelder-Mead",
                          options={"initial_simplex": simplex, "maxfev": 70, "xatol": 0.01, "fatol": 1e-4})
        wheel = moved(result.x, wheel)
        flat = Wheel(wheel.center, wheel.axle, wheel.radius, np.zeros(RINGS))
        costs = np.array([disagreement(flat, views, depth) for depth in DEPTHS])
        costs = cv2.GaussianBlur(costs, (0, 0), 1)
        # Dynamic programming: the cheapest profile that doesn't jump between rings.
        jump = DEPTH_CHANGE_COST * np.abs(np.arange(len(DEPTHS))[:, None] - np.arange(len(DEPTHS)))
        total, previous = costs[:, 0], []
        for ring in range(1, RINGS):
            choices = total[None] + jump
            previous.append(choices.argmin(axis=1))
            total = choices.min(axis=1) + costs[:, ring]
        path = [int(total.argmin())]
        for back in reversed(previous):
            path.append(int(back[path[-1]]))
        profile = np.convolve(np.pad(DEPTHS[path[::-1]], 2, "edge"), np.ones(5) / 5, "valid")
        wheel = Wheel(wheel.center, wheel.axle, wheel.radius, profile)
    return wheel


def paint_face(wheel: Wheel, views: list[View]) -> None:
    """Give every texel the weighted median of the views, favoring those that see it squarely."""
    grid = (np.arange(TEXTURE) + 0.5) / TEXTURE * 2 - 1
    points = wheel.points(*np.meshgrid(grid, -grid))
    colors, weights = [], []
    for view in views:
        color, known = read(view, points)
        colors.append(color)
        weights.append((known + 1e-6) * wheel.facing(view.camera) ** 8)
    colors, weights = np.array(colors), np.array(weights)
    order = np.argsort(colors.mean(axis=3), axis=0)
    ranked = np.cumsum(np.take_along_axis(weights, order, 0), axis=0)
    middle = (ranked < ranked[-1] / 2).sum(axis=0)
    chosen = np.take_along_axis(order, middle[None], 0)
    wheel.texture = np.take_along_axis(colors, chosen[..., None], 0)[0]


def recenter(wheel: Wheel, views: list[View]) -> Wheel:
    """Center the wheel where its face is most symmetric, and size it to reach the bottom of the tire."""
    paint_face(wheel, views)
    face = cv2.GaussianBlur(wheel.texture.mean(axis=2) ** (1 / GAMMA), (0, 0), 1.5)
    x, y = polar()

    def rings(right: float, up: float) -> np.ndarray:
        position = np.dstack([(x * 0.85 + right + 1) / 2, (1 - y * 0.85 - up) / 2]) * TEXTURE
        return sample(face, position)[RINGS // 6:]

    def lopsided(shift: np.ndarray) -> float:
        values = rings(*shift / 10)
        # Lettering and glare are outliers, so compare with each ring's median.
        return float(np.minimum(np.abs(values - np.median(values, axis=1, keepdims=True)), 0.1).mean())

    steps = np.linspace(-1.5, 1.5, 13)
    start = min((np.array([right, up]) for right in steps for up in steps), key=lopsided)
    right, up = minimize(lopsided, start, method="Nelder-Mead").x / 10
    across, upward = wheel.axes()
    center = wheel.center + wheel.radius * (right * across + up * upward)

    angle = np.radians(np.arange(215, 326, 5))
    reach = np.linspace(0.8, 1.1, 61)[:, None]
    disc = Wheel(center, wheel.axle, wheel.radius, np.full(RINGS, wheel.profile[-RINGS // 4:].mean()))
    points = disc.points(reach * np.cos(angle), reach * np.sin(angle))
    on_car = np.mean([read(view, points)[1] for view in views], axis=0) > 0.5
    radius = wheel.radius * np.median(reach[:, 0][np.maximum(on_car.sum(axis=0) - 1, 0)])
    return Wheel(center, wheel.axle, radius, np.zeros(RINGS))


def find_wheels(views: list[View], info: dict, shell: np.ndarray) -> list[Wheel]:
    front, ground = np.array(info["front"]), info["ground"]
    height = shell[:, 2].max() - ground
    along = shell @ front
    middle = (along.min() + along.max()) / 2
    wheels = []
    for side in (np.cross(front, [0, 0, 1]), -np.cross(front, [0, 0, 1])):
        offset = np.percentile((shell @ side)[shell[:, 2] < ground + height / 4], 99)
        for span in ((along.min() + 0.25, middle - 0.35), (middle + 0.35, along.max() - 0.25)):
            wheel = locate(views, front, side, ground, height, offset, span)
            facing = [view for view in views if wheel.facing(view.camera) > MIN_FACING]
            wheel = align(recenter(align(wheel, facing), facing), facing)
            paint_face(wheel, facing)
            wheels.append(wheel)
    return wheels
