/**
 * Panorama locations to put a car in, shared by the software and WebGL renderers. The panorama is
 * projected onto the floor inside the traced outline and onto upright walls beyond it.
 */
import type { CarEntry } from "./format.ts";

export interface Background {
  id: string;
  name: string;
  rotation: number; // degrees the panorama is turned around the car
  cameraHeight: number; // metres above the floor the panorama was taken from
  gain: number; // brightness
  shadow: number; // strength of the car's floor shadow
  /** Where the clear floor ends, as pixels of the panorama at 2048x1024, left to right. */
  floor: [number, number][];
}

const FLOOR_WIDTH = 2048;
const MAX_DISTANCE = 25; // metres; higher traced points are too close to the horizon to measure
const CAR_LENGTH = 4.6; // metres, which gives the model its scale
export const MAX_WALLS = 64;

export const BACKGROUNDS: Background[] = [
  {
    id: "garage",
    name: "Service garage",
    rotation: 0,
    cameraHeight: 1.5,
    gain: 1,
    shadow: 1,
    floor: [
      [17, 569],
      [72, 568],
      [75, 595],
      [121, 596],
      [127, 541],
      [147, 531],
      [217, 531],
      [222, 571],
      [281, 580],
      [288, 532],
      [340, 532],
      [343, 540],
      [408, 540],
      [410, 553],
      [435, 552],
      [439, 535],
      [489, 537],
      [494, 543],
      [553, 543],
      [557, 571],
      [577, 571],
      [581, 539],
      [598, 545],
      [638, 552],
      [663, 562],
      [678, 561],
      [682, 553],
      [717, 553],
      [744, 559],
      [759, 548],
      [797, 565],
      [800, 576],
      [921, 566],
      [1047, 549],
      [1054, 562],
      [1133, 563],
      [1137, 565],
      [1203, 564],
      [1209, 548],
      [1310, 548],
      [1328, 553],
      [1369, 553],
      [1370, 566],
      [1392, 566],
      [1394, 549],
      [1435, 551],
      [1521, 547],
      [1528, 539],
      [1550, 539],
      [1557, 614],
      [1597, 614],
      [1599, 539],
      [1645, 539],
      [1648, 569],
      [1792, 569],
      [1798, 543],
      [1855, 544],
      [1859, 568],
      [1912, 579],
      [1947, 579],
      [1949, 601],
      [1985, 601],
      [1987, 585],
      [2013, 585],
    ],
  },
  {
    id: "hangar",
    name: "Hangar",
    rotation: 0,
    cameraHeight: 1.6,
    gain: 1,
    shadow: 1,
    floor: [
      [2, 567],
      [61, 567],
      [64, 548],
      [125, 548],
      [132, 543],
      [198, 541],
      [202, 543],
      [246, 543],
      [253, 540],
      [268, 540],
      [276, 546],
      [500, 546],
      [509, 540],
      [540, 541],
      [568, 541],
      [576, 547],
      [607, 547],
      [610, 546],
      [678, 546],
      [682, 559],
      [752, 559],
      [785, 560],
      [811, 557],
      [844, 567],
      [910, 567],
      [914, 563],
      [976, 563],
      [981, 556],
      [1014, 557],
      [1064, 558],
      [1067, 563],
      [1111, 563],
      [1115, 550],
      [1176, 550],
      [1181, 544],
      [1198, 541],
      [1286, 540],
      [1290, 535],
      [1323, 535],
      [1326, 537],
      [1532, 537],
      [1537, 535],
      [1592, 535],
      [1611, 544],
      [1666, 544],
      [1680, 555],
      [1710, 555],
      [1728, 562],
      [1791, 562],
      [1802, 567],
      [1921, 567],
      [1925, 561],
      [2011, 560],
      [2046, 562],
    ],
  },
  {
    id: "warehouse",
    name: "Warehouse",
    rotation: 0,
    cameraHeight: 1.6,
    gain: 1,
    shadow: 1,
    floor: [
      [2, 546],
      [37, 552],
      [72, 557],
      [102, 560],
      [104, 571],
      [127, 571],
      [129, 565],
      [191, 575],
      [257, 579],
      [320, 585],
      [378, 587],
      [434, 586],
      [496, 581],
      [544, 576],
      [553, 578],
      [664, 598],
      [728, 607],
      [778, 574],
      [809, 572],
      [812, 565],
      [849, 565],
      [852, 594],
      [912, 590],
      [914, 579],
      [958, 576],
      [1000, 573],
      [1003, 570],
      [1043, 567],
      [1045, 547],
      [1119, 543],
      [1135, 544],
      [1165, 546],
      [1198, 540],
      [1257, 542],
      [1323, 543],
      [1400, 544],
      [1426, 539],
      [1484, 537],
      [1524, 536],
      [1525, 549],
      [1542, 549],
      [1543, 535],
      [1544, 533],
      [1636, 530],
      [1637, 574],
      [1667, 574],
      [1668, 527],
      [1738, 522],
      [1747, 528],
      [1748, 521],
      [1809, 521],
      [1811, 531],
      [1892, 532],
      [1893, 598],
      [1926, 598],
      [1933, 597],
      [1967, 597],
      [1969, 532],
      [1980, 530],
      [2018, 539],
    ],
  },
];

export function findBackground(id: string): Background | undefined {
  return BACKGROUNDS.find((b) => b.id === id);
}

/** A background scaled and turned to one car, in model units. */
export interface Placement {
  center: number[]; // where the panorama was taken from
  ground: number;
  turn: number; // radians
  walls: Float32Array; // the floor outline: ax, ay, bx, by per segment
  gain: number;
  shadow: number;
}

/** `shell` is the car's shape; its length gives the scale of the model. */
export function placeBackground(background: Background, car: CarEntry, shell: Float32Array): Placement {
  const [fx, fy] = car.front;
  let back = Infinity,
    front = -Infinity;
  for (let i = 0; i < shell.length; i += 3) {
    const along = shell[i] * fx + shell[i + 1] * fy;
    back = Math.min(back, along);
    front = Math.max(front, along);
  }
  const metre = (front - back) / Math.hypot(fx, fy) / CAR_LENGTH;
  const turn = Math.atan2(fy, fx) + (background.rotation * Math.PI) / 180;
  const corners = background.floor.map(([x, y]) => {
    const below = (y / (FLOOR_WIDTH / 2) - 0.5) * Math.PI;
    const distance = Math.min(MAX_DISTANCE, background.cameraHeight / Math.tan(below)) * metre;
    const bearing = (0.5 - x / FLOOR_WIDTH) * 2 * Math.PI + turn;
    return [Math.cos(bearing) * distance, Math.sin(bearing) * distance];
  });
  const walls = new Float32Array(corners.length * 4);
  corners.forEach((corner, i) => walls.set([...corner, ...corners[(i + 1) % corners.length]], i * 4));
  return {
    center: [0, 0, car.ground + background.cameraHeight * metre],
    ground: car.ground,
    turn,
    walls,
    gain: background.gain,
    shadow: background.shadow,
  };
}
