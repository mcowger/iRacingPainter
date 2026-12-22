/**
 * The angle picker: a side view to choose among the heights the car was captured from, and a view
 * from above, nose up, of the cameras around it at that height.
 */
import type { ViewEntry } from "../core/format.ts";

interface Car {
  views: ViewEntry[];
  presets: { name: string; view: string }[];
}

interface Height {
  elevation: number;
  views: ViewEntry[];
}

interface Angle {
  azimuth: number;
  elevation: number;
}

const SVG = "http://www.w3.org/2000/svg";
const CAMERA = "M-6 -6H6V2H3L5 7H-5L-3 2H-6Z"; // lens towards +y, which rotation turns to face the car
const CAMERA_SCALE = 1.5;
const HIT_RADIUS = 10;
const AROUND = 112; // radius of the cameras in the view from above
const PIVOT = [200, 150]; // the car in the side view
const ARC = 145;
const LABEL_ARC = ARC + 24;
const SIDE_CAR = `
  <path class="ground" d="M-78 19H80"/>
  <path class="body" d="M-62 9L-60 0Q-46 -8 -28 -9Q-12 -25 6 -24Q23 -23 33 -11L55 -11L57 -23H68V9Z"/>
  <g class="wheels"><circle cx="-36" cy="8" r="11"/><circle cx="42" cy="8" r="11"/></g>`;
const TOP_CAR = `
  <g transform="scale(1.8)">
    <g class="wheels"><rect x="-15" y="-19" width="5" height="11" rx="2"/><rect x="10" y="-19" width="5" height="11" rx="2"/>
      <rect x="-15" y="9" width="5" height="11" rx="2"/><rect x="10" y="9" width="5" height="11" rx="2"/></g>
    <path class="body" d="M-6 -27Q0 -30 6 -27L9 -19L12 -16V-8L9 -4V8L12 11V21H-12V11L-9 8V-4L-12 -8V-16L-9 -19Z"/>
    <ellipse class="cockpit" cx="0" cy="-2" rx="5" ry="9"/>
    <rect class="body" x="-13" y="23" width="26" height="4" rx="1"/>
  </g>
  <text y="-137">FRONT</text><text y="144">REAR</text>
  <text transform="translate(140 0) rotate(90)">RIGHT</text><text transform="translate(-140 0) rotate(-90)">LEFT</text>`;

/** Azimuth 0 is above the car, 90 (its right side) to the right. */
function above(azimuth: number): [number, number] {
  const turn = (azimuth * Math.PI) / 180;
  return [AROUND * Math.sin(turn), -AROUND * Math.cos(turn)];
}

function beside(elevation: number, radius = ARC): [number, number] {
  const rise = (elevation * Math.PI) / 180;
  return [PIVOT[0] - radius * Math.cos(rise), PIVOT[1] - radius * Math.sin(rise)];
}

const aboveTransform = (azimuth: number) => `translate(${above(azimuth).join(" ")}) rotate(${azimuth}) scale(${CAMERA_SCALE})`;
const besideTransform = (elevation: number) =>
  `translate(${beside(elevation).join(" ")}) rotate(${elevation - 90}) scale(${CAMERA_SCALE})`;
const turnBetween = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

function shape(tag: string, attributes: Record<string, string | number>): SVGElement {
  const made = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, String(value));
  return made;
}

function group(content: string, attributes: Record<string, string> = {}) {
  const made = shape("g", attributes);
  made.innerHTML = content;
  return made;
}

export function cameraMap(side: SVGSVGElement, top: SVGSVGElement, caption: HTMLElement, pick: (view: ViewEntry) => void) {
  const names = new Map<string, string>();
  let heights: Height[] = [];
  let shown: Height | undefined; // the height whose cameras are in the view from above
  let at: Angle = { azimuth: 0, elevation: 0 };
  let selected = "";
  const sideSight = shape("line", { class: "sight", x2: PIVOT[0], y2: PIVOT[1] });
  const topSight = shape("line", { class: "sight", x2: 0, y2: 0 });
  const sideFree = shape("path", { class: "free", d: CAMERA });
  const topFree = shape("path", { class: "free", d: CAMERA });
  const around = shape("g", {});

  const describe = ({ azimuth, elevation }: Angle) =>
    `${Math.round(azimuth) % 360}° around, ${Math.round(elevation)}° up`;
  // Cameras without a preset name are described by their position alone.
  const label = (name: string | undefined, angle: Angle) => (name ? `${name} · ${describe(angle)}` : describe(angle));

  /** A clickable camera. Its text is shown in the caption while it is pointed at. */
  function camera(text: string, transform: string, data: Record<string, string>, choose: () => void) {
    const made = shape("g", { class: "camera", role: "button", tabindex: 0, "aria-label": text, transform, ...data });
    const title = shape("title", {});
    title.textContent = text;
    made.append(title, shape("circle", { class: "hit", r: HIT_RADIUS }), shape("path", { d: CAMERA }));
    const preview = () => (caption.textContent = text);
    const restore = () => (caption.textContent = selected);
    made.addEventListener("pointerenter", preview);
    made.addEventListener("pointerleave", restore);
    made.addEventListener("focus", preview);
    made.addEventListener("blur", restore);
    made.addEventListener("click", choose);
    made.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      choose();
    });
    return made;
  }

  /** Change height, keeping as close as possible to the current direction. */
  function climb(height: Height) {
    pick(height.views.reduce((best, v) =>
      turnBetween(v.azimuth, at.azimuth) < turnBetween(best.azimuth, at.azimuth) ? v : best));
  }

  function showHeight(height: Height) {
    shown = height;
    around.replaceChildren(...height.views.map((view) =>
      camera(label(names.get(view.name), view), aboveTransform(view.azimuth), { "data-view": view.name }, () => pick(view))));
  }

  return {
    show(car: Car) {
      names.clear();
      for (const { name, view } of car.presets) names.set(view, names.has(view) ? `${names.get(view)}, ${name}` : name);
      const orbits = Map.groupBy(car.views, (v) => v.name.split("_")[0]);
      heights = [...orbits.values()]
        .map((views) => ({ views, elevation: views.reduce((sum, v) => sum + v.elevation, 0) / views.length }))
        .sort((a, b) => a.elevation - b.elevation);
      shown = undefined;
      side.replaceChildren(
        group(SIDE_CAR, { transform: `translate(${PIVOT.join(" ")})` }),
        sideSight,
        ...heights.flatMap((height, i) => {
          const [x, y] = beside(height.elevation, LABEL_ARC);
          const degrees = shape("text", { x, y: y + 4 });
          degrees.textContent = `${Math.round(height.elevation)}°`;
          return [degrees, camera(`${degrees.textContent} up`, besideTransform(height.elevation),
            { "data-height": String(i) }, () => climb(height))];
        }),
        sideFree);
      top.replaceChildren(shape("circle", { class: "ring", r: AROUND }), group(TOP_CAR), topSight, around, topFree);
    },

    /** Mark the captured view being shown, or where a free camera is. */
    update(golden: ViewEntry | undefined, azimuth: number, elevation: number) {
      at = golden ?? { azimuth, elevation };
      const height = golden
        ? heights.find((h) => h.views.some((v) => v.name === golden.name))!
        : heights.reduce((best, h) =>
          (Math.abs(h.elevation - elevation) < Math.abs(best.elevation - elevation) ? h : best));
      if (height !== shown) showHeight(height);
      for (const made of side.querySelectorAll("[data-height]"))
        made.setAttribute("aria-pressed", String(heights[Number((made as SVGElement).dataset.height)] === height));
      for (const made of top.querySelectorAll("[data-view]"))
        made.setAttribute("aria-pressed", String((made as SVGElement).dataset.view === golden?.name));
      for (const [line, [x, y]] of [[sideSight, beside(at.elevation)], [topSight, above(at.azimuth)]] as const) {
        line.setAttribute("x1", String(x));
        line.setAttribute("y1", String(y));
      }
      sideFree.setAttribute("transform", besideTransform(at.elevation));
      topFree.setAttribute("transform", aboveTransform(at.azimuth));
      sideFree.style.display = topFree.style.display = golden ? "none" : "";
      selected = label(golden ? names.get(golden.name) : "free angle", at);
      caption.textContent = selected;
    },
  };
}
