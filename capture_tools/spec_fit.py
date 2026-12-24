#!/usr/bin/env python3
"""Fit the viewer's spec map shading to the shots of irpaint-capture --spec.

A small network maps a painted pixel's light under no spec map (under white and black paint),
its surface direction and the spec map value to its light under that spec map. Its inputs are
defined here and in viewer/src/core/spec.ts, which must agree.
"""
import argparse
import base64
import json
from pathlib import Path

import cv2
import numpy as np

from preview_angle import Camera, load_obj, rasterize

GAMMA = 2.4
HIDDEN = 32
BATCH = 2048
STEPS = 40000
PIXELS_PER_SHOT = 4000
HELD_VIEW = "orbit0_08"
HELD_SPECS = {(0, 128, 64, 255), (128, 0, 0, 255), (255, 64, 16, 255)}
MODEL = Path(__file__).resolve().parent.parent / "viewer/src/core/spec-model.json"


def read(path: Path) -> np.ndarray:
    image = cv2.imread(str(path))
    if image is None:
        raise SystemExit(f"cannot read {path}")
    return image[:, :, ::-1].astype(np.float32) / 255


def register(capture: np.ndarray, shot: np.ndarray) -> np.ndarray:
    """The scaling and shift that carry a pixel of the car's capture onto the shot."""
    sift = cv2.SIFT_create(4000)
    gray = [cv2.cvtColor((image * 255).astype(np.uint8), cv2.COLOR_RGB2GRAY) for image in (capture, shot)]
    (keys_a, a), (keys_b, b) = (sift.detectAndCompute(image, None) for image in gray)
    good = [m for m, n in cv2.BFMatcher().knnMatch(a, b, k=2) if m.distance < 0.75 * n.distance]
    matrix, _ = cv2.estimateAffinePartial2D(
        np.float32([keys_a[m.queryIdx].pt for m in good]),
        np.float32([keys_b[m.trainIdx].pt for m in good]), ransacReprojThreshold=1.0)
    return matrix


def vertex_normals(vertices: np.ndarray, faces: np.ndarray) -> np.ndarray:
    corners = vertices[faces]
    face = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    normals = np.zeros_like(vertices)
    for corner in range(3):
        np.add.at(normals, faces[:, corner], face)
    return normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-12)


def view_geometry(capture: Path, view: str, matrix: np.ndarray, size: tuple[int, int]):
    """Per pixel of a shot: whether it shows the mesh, its normal and the ray to it."""
    model = json.loads((capture / "mesh/cameras.json").read_text())
    vertices, faces, _ = load_obj(capture / "mesh/mesh.obj")
    normals = vertex_normals(vertices, faces)
    scale, shift = matrix[0, 0], matrix[:, 2]
    shot = {**model, "width": size[0], "height": size[1], "focal": model["focal"] * scale,
            "principal": (np.array(model["principal"]) * scale + shift).tolist()}
    pose = model["views"][view]
    camera = Camera(shot, np.array(pose["rotation"]), np.array(pose["center"]))
    # The normal is interpolated by drawing each of its components as a texture coordinate.
    drawn = [rasterize(camera, vertices, faces, normals[:, pair])[:2] for pair in ([0, 1], [2, 2])]
    normal = np.dstack([drawn[0][1], drawn[1][1][..., 0]])
    return np.isfinite(drawn[0][0]) & (drawn[0][0] > 0), normal, camera.rays(), np.array(pose["rotation"])


def features(white: np.ndarray, black: np.ndarray, normal: np.ndarray, ray: np.ndarray,
             rotation: np.ndarray) -> np.ndarray:
    """Everything but the spec value. Directions are relative to the way the camera faces."""
    normal = normal / np.maximum(np.linalg.norm(normal, axis=1, keepdims=True), 1e-12)
    ray = ray / np.linalg.norm(ray, axis=1, keepdims=True)
    facing = -(normal * ray).sum(1, keepdims=True)
    normal = np.where(facing < 0, -normal, normal)
    facing = np.abs(facing)
    reflected = ray + 2 * facing * normal
    forward = rotation[2] * [1, 1, 0]
    forward /= np.linalg.norm(forward)
    frame = np.array([[forward[1], -forward[0], 0], forward, [0, 0, 1]])
    return np.hstack([white, black, normal @ frame.T, reflected @ frame.T, facing]).astype(np.float32)


def spec_features(values: tuple[int, ...]) -> np.ndarray:
    metallic, roughness, coat, mask = (value / 255 for value in values)
    return np.float32([metallic, roughness, coat, coat > 0, mask])


def load(shots: Path, capture: Path, random: np.random.Generator):
    """Return (view, spec, inputs, targets) per shot pair, targets relative to no spec map."""
    pairs = []
    for folder in sorted(shots.glob("orbit*")):
        view = folder.name
        names = sorted(p.name.removesuffix("-white.png") for p in folder.glob("*-white.png"))
        base = [read(capture / view / f"{paint}.png") for paint in ("white", "black")]
        sample = read(folder / f"{names[0]}-white.png")
        size = (sample.shape[1], sample.shape[0])
        matrix = register(base[0], read(folder / "0_64_16_255-white.png"))
        base = [cv2.warpAffine(image, matrix, size, flags=cv2.INTER_AREA) for image in base]
        on, normal, rays, rotation = view_geometry(capture, view, matrix, size)
        # Only pixels well inside the paint, away from edges that registration may misplace.
        painted = on & ((base[0] ** GAMMA - base[1] ** GAMMA).min(2) > 0.05)
        painted = cv2.erode(painted.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)
        where = np.flatnonzero(painted)
        for name in names:
            spec = tuple(map(int, name.split("_")))
            picked = np.unravel_index(random.choice(where, PIXELS_PER_SHOT), painted.shape)
            white, black = (image[picked] for image in base)
            inputs = features(white, black, normal[picked], rays[picked], rotation)
            inputs = np.hstack([inputs, np.tile(spec_features(spec), (PIXELS_PER_SHOT, 1))])
            target = np.hstack([read(folder / f"{name}-{paint}.png")[picked] for paint in ("white", "black")])
            pairs.append((view, spec, inputs, target - np.hstack([white, black])))
        print(f"loaded {view}: {len(names)} spec maps", flush=True)
    return pairs


def train(inputs: np.ndarray, targets: np.ndarray, random: np.random.Generator):
    mean, spread = inputs.mean(0), inputs.std(0) + 1e-6
    inputs = (inputs - mean) / spread
    sizes = [inputs.shape[1], HIDDEN, HIDDEN, targets.shape[1]]
    weights = [(random.standard_normal((a, b)) * np.sqrt(2 / a)).astype(np.float32) for a, b in zip(sizes, sizes[1:])]
    biases = [np.zeros(b, np.float32) for b in sizes[1:]]
    weights[-1] *= 0.1
    parameters = weights + biases
    first = [np.zeros_like(p) for p in parameters]
    second = [np.zeros_like(p) for p in parameters]
    for step in range(1, STEPS + 1):
        picked = random.integers(0, len(inputs), BATCH)
        layers = [inputs[picked]]
        for w, b in zip(weights[:-1], biases[:-1]):
            layers.append(np.maximum(layers[-1] @ w + b, 0))
        error = layers[-1] @ weights[-1] + biases[-1] - targets[picked]
        # A gentle Huber loss: highlights a pixel out of place should not dominate.
        slope = np.clip(error / 0.04, -1, 1) / BATCH
        gradients = [None] * len(parameters)
        for i in reversed(range(len(weights))):
            gradients[i] = layers[i].T @ slope
            gradients[len(weights) + i] = slope.sum(0)
            if i:
                slope = (slope @ weights[i].T) * (layers[i] > 0)
        rate = 0.004 * (0.5 + 0.5 * np.cos(np.pi * step / STEPS)) + 2e-5
        for p, g, m, v in zip(parameters, gradients, first, second):
            m += 0.1 * (g - m)
            v += 0.001 * (g * g - v)
            p -= rate * (m / (1 - 0.9**step)) / (np.sqrt(v / (1 - 0.999**step)) + 1e-8)
    return mean, spread, weights, biases


def predict(model, inputs: np.ndarray) -> np.ndarray:
    mean, spread, weights, biases = model
    value = (inputs - mean) / spread
    for w, b in zip(weights[:-1], biases[:-1]):
        value = np.maximum(value @ w + b, 0)
    return value @ weights[-1] + biases[-1]


def report(label: str, model, pairs) -> None:
    """Mean error in 8-bit levels, against leaving the light as it is."""
    if not pairs:
        return
    fitted = np.mean([np.abs(predict(model, x) - y).mean() for _, _, x, y in pairs]) * 255
    ignored = np.mean([np.abs(y).mean() for *_, y in pairs]) * 255
    print(f"{label}: {fitted:.2f} levels (ignoring the spec map: {ignored:.2f})")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("shots", type=Path, help="output of irpaint-capture --spec")
    parser.add_argument("capture", type=Path, help="irpaint-capture capture of the same car, with its mesh")
    parser.add_argument("--validate", action="store_true",
                        help="hold a view and some spec maps out, report the error and write nothing")
    args = parser.parse_args()
    random = np.random.default_rng(0)
    pairs = load(args.shots, args.capture, random)

    held = lambda pair: args.validate and (pair[0] == HELD_VIEW or pair[1] in HELD_SPECS)
    used = [p for p in pairs if not held(p)]
    model = train(np.vstack([p[2] for p in used]), np.vstack([p[3] for p in used]), random)
    report("fitted shots", model, used)
    if args.validate:
        report("held-out view", model, [p for p in pairs if p[0] == HELD_VIEW and p[1] not in HELD_SPECS])
        report("held-out spec maps", model, [p for p in pairs if p[1] in HELD_SPECS and p[0] != HELD_VIEW])
        return 0

    mean, spread, weights, biases = model
    # Input scaling is folded into the first layer, so that the viewer only multiplies and adds.
    biases[0] = biases[0] - (mean / spread) @ weights[0]
    weights[0] = weights[0] / spread[:, None]
    layers = [{"inputs": w.shape[0], "outputs": w.shape[1],
               "data": base64.b64encode(np.vstack([w, b]).astype("<f4").tobytes()).decode()}
              for w, b in zip(weights, biases)]
    MODEL.write_text(json.dumps({"layers": layers}) + "\n")
    print(f"wrote {MODEL}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
