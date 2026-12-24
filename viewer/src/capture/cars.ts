import carPaths from "../../../capture_tools/car_paths.json";

export interface Car {
  name: string;
  paintDir: string;
}

const CARS: Car[] = Object.entries(carPaths.cars).map(([name, paintDir]) => ({ name, paintDir }));

export function nameKey(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** The cars whose name or paint folder has every word of text. */
export function searchCars(text: string): Car[] {
  const words = text.split(/\s+/).map(nameKey).filter(Boolean);
  if (!words.length) return [];
  return CARS.filter(({ name, paintDir }) =>
    words.every((word) => nameKey(name).includes(word) || nameKey(paintDir).includes(word)),
  );
}

/** The one car meant by a display name, a paint folder, or a unique part of either. */
export function resolveCar(requested: string): Car {
  const query = nameKey(requested);
  const exact = CARS.find((car) => nameKey(car.name) === query) ?? CARS.find((car) => nameKey(car.paintDir) === query);
  if (exact) return exact;
  const partial = query
    ? CARS.filter((car) => nameKey(car.name).includes(query) || nameKey(car.paintDir).includes(query))
    : [];
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    const options = partial
      .slice(0, 8)
      .map((car) => car.name)
      .join(", ");
    throw new Error(`car "${requested}" is ambiguous; matches: ${options}`);
  }
  throw new Error(`unknown car "${requested}"`);
}

/** Compare two car names, either of which the car list may have cut off with dots. */
export function sameCar(shown: string, wanted: string): boolean {
  const a = nameKey(shown);
  const b = nameKey(wanted);
  if (!a || !b) return false;
  const cut = (text: string) => /(\.\.|…)$/.test(text.trimEnd());
  return a === b || (cut(shown) && b.startsWith(a)) || (cut(wanted) && a.startsWith(b));
}
