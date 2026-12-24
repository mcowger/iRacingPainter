/** Read an OBJ as `bun run mesh` writes it: faces index points, and UVs have their origin at the top left. */
export async function loadObj(path: string) {
  const points: number[] = [];
  const uv: number[] = [];
  const faces: number[] = [];
  for (const line of (await Bun.file(path).text()).split("\n")) {
    const [kind, ...values] = line.split(" ");
    if (kind === "v") points.push(...values.map(Number));
    else if (kind === "vt") uv.push(Number(values[0]), 1 - Number(values[1]));
    else if (kind === "f") faces.push(...values.map((value) => parseInt(value, 10) - 1));
  }
  return {
    points: Float64Array.from(points),
    faces: Int32Array.from(faces),
    uv: uv.length ? Float64Array.from(uv) : null,
  };
}
