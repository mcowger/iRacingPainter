import { expect, test } from "bun:test";
import { encodeStamps } from "../src/bake/stamps";
import { numberMask, numberPair, reconstruct, stampView } from "../src/capture/number-overlay";

function example(reverse = false, duplicate = false) {
  const width = 160,
    height = 100;
  const picture = (value: number) => ({ width, height, data: new Uint8Array(width * height * 3).fill(value) });
  const black = picture(20),
    white = picture(220);
  // Different silhouettes distinguish opposite cameras from an accidentally repeated frame.
  if (reverse) white.data.fill(30, 0, width * 5 * 3);
  const stampedBlack = structuredClone(black),
    stampedWhite = structuredClone(white);
  function stripe(x: number, y: number, w: number, h: number) {
    for (const p of [stampedBlack, stampedWhite])
      for (let j = y; j < y + h; j++) p.data.fill(90, (j * width + x) * 3, (j * width + x + w) * 3);
  }
  const left = reverse ? 70 : 30;
  for (const x of duplicate ? [left, left + 42] : [left])
    for (const offset of [0, 12]) {
      stripe(x + offset, 34, 6, 26);
      stripe(x + offset - 3, 34, 4, 5);
    }
  stripe(12, 80, 120, 4);
  return stampView({ black, white, stampedBlack, stampedWhite });
}

test("removing a spaced number reveals the livery under both digits but retains a trim stripe", () => {
  const a = example();
  const pair = numberPair(a, example(true));
  const mask = numberMask(a, [pair.regions[0]]);
  const clean = structuredClone(a.calibration.white);
  const pixel = (x: number, y: number) => (y * clean.width + x) * 3;
  clean.data.set([40, 100, 180], pixel(31, 41));
  const { on, off } = reconstruct(a, clean, mask);
  expect([...off.data.slice(pixel(31, 41), pixel(31, 41) + 3)]).toEqual([40, 100, 180]);
  expect(on.data[pixel(31, 41)]).toBe(90);
  expect(off.data[pixel(43, 41)]).toBe(220);
  expect(off.data[pixel(43, 81)]).toBe(90);
});

test("only a visible driver mark adds a name layer; the number and trim stay separate", () => {
  const view = example();
  const mask = numberMask(view, [numberPair(view, example(true)).regions[0]]);
  const { stampedBlack, stampedWhite } = view.calibration;
  const name = structuredClone(stampedBlack);
  const p = 10 * name.width + 23;
  name.data[p * 3] += 3;
  expect(encodeStamps(view, name, stampedWhite, mask).names).toBe(0);
  name.data[p * 3] = 205;
  const { bytes, names } = encodeStamps(view, name, stampedWhite, mask);
  expect(names).toBe(1);
  expect(bytes[p * 7]).toBe(3);
  expect(bytes[(41 * name.width + 31) * 7]).toBe(2);
  expect(bytes[(81 * name.width + 43) * 7]).toBe(1);
});

test("duplicate cameras, ambiguous pairs and missing stamps do not produce a number", () => {
  const a = example();
  expect(() => numberPair(a, a)).toThrow("duplicate");
  const panels = [example(), example(true)].map(({ calibration }) => {
    const { black, white } = calibration;
    const stampedBlack = structuredClone(black),
      stampedWhite = structuredClone(white);
    for (const p of [stampedBlack, stampedWhite])
      for (let j = 30; j < 60; j++) p.data.fill(60, j * 480 + 90, j * 480 + 180);
    return stampView({ black, white, stampedBlack, stampedWhite });
  });
  expect(() => numberPair(panels[0], panels[1])).toThrow("no reliable");
  expect(() => numberPair(example(false, true), example(true, true))).toThrow("ambiguous");
  const { black, white } = example(true).calibration;
  expect(() => numberPair(a, stampView({ black, white, stampedBlack: black, stampedWhite: white }))).toThrow(
    "no reliable",
  );
});
