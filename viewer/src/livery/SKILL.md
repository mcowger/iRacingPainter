---
name: iracing-livery-design
description: Design an iRacing paint for the project's car by writing design.ts, building it and checking the result. Use when asked to design, draw, adapt or change a livery, apply concept art to the car, find where things sit on the car, or check a paint.
---

# Designing a paint

A project is one paint for one car. Use named layers to build `design.ts`. The engine turns it
into the paint and its spec map. Concept art the user uploaded is in `uploads/`. Read the images.

## Tools

These and the file tools are all there is. There is no shell, Python, Node or ImageMagick.

| Tool                                          | What it gives                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_layers`                                 | paint layers from bottom to top. Give `name` to read just that layer and its source                                                                                                                                                                                                                                                                                                                                    |
| `add_layer`, `edit_layer`                     | add a named element or replace its function body                                                                                                                                                                                                                                                                                                                                                                       |
| `set_layer_properties`                        | change `visible`, `opacity`, `locked` or `index` (0 is bottom)                                                                                                                                                                                                                                                                                                                                                         |
| `remove_layer`                                | remove one named element                                                                                                                                                                                                                                                                                                                                                                                               |
| `preview_layer`                               | show one layer over grey, even if hidden, without saving a version                                                                                                                                                                                                                                                                                                                                                     |
| `save_note`, `delete_note`, `read_all_notes`  | named notes on the design: colours, fonts, the user's likes and decisions                                                                                                                                                                                                                                                                                                                                              |
| `project_info`                                | the car, the notes, the concept art with sizes, and every version with its check results                                                                                                                                                                                                                                                                                                                               |
| `describe_car`                                | extents, body widths, wheel arches, wings, number panels and the template's layer names; with `layer` (a pattern such as `sponsor`), where those layers sit on the car                                                                                                                                                                                                                                                 |
| `image_colors`                                | size and dominant colours of an image or a part of it: take the palette of concept art from here, not by eye                                                                                                                                                                                                                                                                                                           |
| `view_image`                                  | several images stacked at one width, optionally cropped: compare the concept with `ortho_view`, or zoom in                                                                                                                                                                                                                                                                                                             |
| `generate_image`                              | only if the user set an image model: artwork from a prompt and reference images, saved to `exports/`                                                                                                                                                                                                                                                                                                                   |
| `codemode`                                    | a JavaScript script calling `tools.read`, `tools.write`, `tools.edit`, `tools.ls`, `tools.copy_file`, `tools.move_file`, `tools.delete_file`, `tools.project_info`, `tools.save_note`, `tools.delete_note`, `tools.read_all_notes`, `tools.describe_car`, `tools.image_colors`, `tools.search_fonts` and `tools.web_search`: batch calls and keep only what you need. The tools that show pictures are called directly |
| `read`, `write`, `edit`, `ls`, `find`, `grep` | files                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `copy_file`, `move_file`                      | copy or rename within the project, such as `versions/3/design.ts` back to `design.ts`                                                                                                                                                                                                                                                                                                                                  |
| `delete_file`                                 | remove a file within the project                                                                                                                                                                                                                                                                                                                                                                                       |
| `search_fonts`                                | Google Fonts families by name, category, weight or italic, most used first                                                                                                                                                                                                                                                                                                                                             |
| `text_to_shapes`                              | names, numbers and sponsors in any Google Font, as shapes like `trace_image`                                                                                                                                                                                                                                                                                                                                           |
| `edit_image`                                  | crop, resize, blur, recolour, remove a background, composite: saves `exports/<name>.png`, which `lib.loadImage` reads                                                                                                                                                                                                                                                                                                  |
| `trace_image`                                 | a logo or artwork as vector shapes: an SVG for the user and polygons for `design.ts`                                                                                                                                                                                                                                                                                                                                   |
| `web_search`                                  | web pages and picture URLs for a query, such as liveries to take inspiration from                                                                                                                                                                                                                                                                                                                                      |
| `fetch_url`                                   | a web page as Markdown, or a picture saved under `downloads/`, such as inspiration the user links to                                                                                                                                                                                                                                                                                                                   |
| `diff_images`                                 | where two images differ, such as before and after a change                                                                                                                                                                                                                                                                                                                                                             |
| `export_collage`                              | renders and concept art in one picture the user can save                                                                                                                                                                                                                                                                                                                                                               |
| `build_paint`                                 | runs `design.ts`: check report, a contact sheet of the car, an overlay of missed texels, whatever the design printed. Saves a version                                                                                                                                                                                                                                                                                  |
| `render_paint`                                | the last build from views you name (`front`, `rear`, `right`, `left`, `top`, `front-right`, `rear-left-mid`, `right-high`, ...); `zoom` 1 to 4 magnifies them around `x`, `y` (fractions of the view) to check details                                                                                                                                                                                                 |
| `ortho_view`                                  | flat unlit side views of the last build, right over left, with rulers in car units                                                                                                                                                                                                                                                                                                                                     |

A zoomed `render_paint` draws the car differently from an unzoomed one and can lose thin parts, such as wing
supports. Use zoom to judge the paint on a panel, not the car's shape, and check an unzoomed render before treating
something as missing.

## Workflow

1. Call `project_info` (follow its notes) and `describe_car`, read the concept art, and take its palette with `image_colors`.
   One `codemode` script can do the data calls at once:

   ```js
   const [project, car] = await Promise.all([tools.project_info({}), tools.describe_car({})]);
   const palettes = await Promise.all(project.uploads.map((u) => tools.image_colors({ path: u.path })));
   return { project, car, palettes };
   ```

2. Call `list_layers`. Add or edit the relevant layers, call `build_paint`, look at the contact sheet.
3. Compare the side views of the concept with `ortho_view`. It has no lighting, no spec map and no
   tyres or number plates in the way; grey gaps are surfaces the car's mesh lacks.
4. Adjust only the layers that need work, rebuild, repeat.
5. Look at the missed overlay: it shows surfaces the previews do not.

## Paint layers

Start a new design with `add_layer` for the base. Give each stripe group, logo and other element the user
might change separately its own name. These are your paint layers, not the car template masks in `lib.layers`.
Use `list_layers` with `name` before editing. Keep unrelated layers and their assets intact. Never unlock a
layer unless the user asks. Unlock with `locked: false` in a separate call. Use the layer tools, not file
edits, for layered designs. Only if `list_layers` reports `legacy`, edit the existing `design.ts` directly.

`source` is the body of an async TypeScript function with `car` and `lib` in scope. No imports or exports.
Treat the inputs as read-only. Return the channels you want to change. Colour is one RGB triple or a
`Float32Array` of `car.count * 3` values. `metallic` and `rough` are numbers or `Float32Array`s of `car.count`
values. All three use 0..255. `alpha` is a number or a mask of `car.count` values, 0..1, default 1.
Each channel blends over the one below at `alpha * opacity`. Omitted channels stay as they were.
The stack starts on grey (128), metallic 0, rough 128. For example, in `codemode`:

```js
await tools.add_layer({ name: "Navy base", source: 'return {colour: lib.rgb("102040"), rough: 95};' });
await tools.add_layer({
  name: "Centre stripe",
  source: `
  const alpha = Float32Array.from(car.lat, y => lib.span(y, -0.12, 0.12));
  return {colour: lib.rgb("FF7700"), alpha, metallic: 160};
`,
});
```

Call the data tools from `codemode` or directly. Call `preview_layer` directly to inspect one element.
Use `build_paint` to check the full design and save a version.

## design.ts

It runs on its own in a child process and must not import anything from irpaint: everything comes
in through `car` and `lib`. It exports two things.

```ts
export const CARBON: [number, number, number]; // colour of texels with no position
export default function (car, lib): Paint | Promise<Paint>;

interface Paint {
  colour: Float32Array; // car.count * 3 values, 0..255
  metallic: Float32Array | number; // car.count values or one, 0..255
  rough: Float32Array | number; // likewise
}
```

Every value must be finite. There is a time limit of three minutes. `console.log` output comes back
from `build_paint`, and errors come back with line numbers. There is no numpy: loop over the typed
arrays. Clear coat stays the template's own, and previews only approximate the finish.

The trim of the car's template (pit box colours, carbon, blackout and dark decal parts) is laid over
your paint. Its sponsor decals are not.

### car

Everything is a function of 3D position, so sides match and patterns cross UV seams. Units: long
(+ nose), lat (+ right), up. Per-texel arrays hold `car.count` texels; `p` and `nrm` hold 3 values
per texel: texel `i` is at `car.p[i*3]`, `car.p[i*3+1]`, `car.p[i*3+2]`.

| Member                                     | Meaning                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `id`, `count`                              | car id, number of texels                                                                                     |
| `p`, `nrm`                                 | `Float32Array`: position and normal per texel, folded onto the right side (lat >= 0)                         |
| `lat`                                      | signed lat, for anything that must not mirror, such as lettering                                             |
| `y`, `x`                                   | sheet texel, for `lib.weave`                                                                                 |
| `sharp`                                    | 0 where the position is a guess that smears fine detail                                                      |
| `tail`, `nose`, `half`, `floor`, `roof`    | extents                                                                                                      |
| `canvas({long: [a, b], half, up: [c, d]})` | returns a function mapping points (3 per point) into your own layout space, stretched to fit the car         |
| `arches`                                   | `{long, up, radius}`, rear then front; empty on open-wheel cars                                              |
| `wing`                                     | rear wing `{front, low, span, plate: {longLow, longHigh, upLow, upHigh} or null}`, or null                   |
| `frontWing`                                | open-wheel cars only `{back, front, top, span}`, otherwise null                                              |
| `wingPlane`, `endplate`                    | masks (`Uint8Array`) of the rear wing's and its endplates' texels                                            |
| `bodyHalf(long)`                           | half width of the body without wings                                                                         |
| `numbers`                                  | panels where the sim draws car numbers: `{facing: "side"\|"top"\|"rear", low: [long, lat, up], high: [...]}` |
| `regions(solid)`                           | where each region of a template layer sits: `{low, high, normal, share}[]`; `solid` comes from `lib.layer`   |

To find where a template layer sits, print it from a build:
`console.log(car.regions(lib.layer(lib.layers.find((n) => /sponsor/i.test(n))!)))`.

### lib

Colours are `[r, g, b]`, 0..255. `AA` is the half width of a soft edge, about one texel in car units.

| Function                                                                                    | Meaning                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rgb("0A0914")`                                                                             | colour from hex                                                                                                                                                                                                                                                                                                                                         |
| `clamp(x, lo = 0, hi = 1)`, `smooth(e0, e1, x)`                                             | scalar; `smooth` is the smoothstep                                                                                                                                                                                                                                                                                                                      |
| `span(x, lo, hi, aa = AA)`                                                                  | 1 between lo and hi, soft edges                                                                                                                                                                                                                                                                                                                         |
| `mix(a, b, t)`                                                                              | two colours blended                                                                                                                                                                                                                                                                                                                                     |
| `fill(count, colour)`                                                                       | `Float32Array` of one colour                                                                                                                                                                                                                                                                                                                            |
| `lay(colour, alpha, tint)`                                                                  | lays `tint` over `colour` in place and returns it. It covers the whole car in one call, so never call it inside a loop; `alpha` is an array per texel or `(i) => number`; `tint` is one colour or an array per texel. `rgb`, `clamp`, `smooth`, `span` and `mix` work on one value; `lay`, `fill`, `weave`, `noise`, `fbm` and `sample` on whole arrays |
| `random(seed)`                                                                              | `{random(), uniform(lo, hi), integer(lo, hi), normal(mean, dev), choice(items)}`, repeatable. Never use `Math.random`                                                                                                                                                                                                                                   |
| `noise(points, scale, seed)`, `fbm(...)`                                                    | 3D value noise 0..1 at points (3 per point); `fbm` is four octaves                                                                                                                                                                                                                                                                                      |
| `weave(y, x, colour)`                                                                       | carbon twill per texel: `lib.weave(car.y, car.x, CARBON)`                                                                                                                                                                                                                                                                                               |
| `numberPlates(colour, car, {plate, border, width, margin: [along, across], lean?, taper?})` | bordered plates behind the car numbers, in place                                                                                                                                                                                                                                                                                                        |
| `nearest(points).query(queries, k = 1, maxDistance)`                                        | k-d tree; `{distance, index}`, k per query, `Infinity` and -1 where none                                                                                                                                                                                                                                                                                |
| `sheet([u0, v0], [u1, v1], pixel)`                                                          | an empty flat drawing `{width, height, origin, pixel, data}` in car units                                                                                                                                                                                                                                                                               |
| `line(sheet, [[u, v], ...], width, value = 1)`                                              | polyline with round caps                                                                                                                                                                                                                                                                                                                                |
| `disc(sheet, [u, v], radius, value = 1)`, `polygon(sheet, points, value = 1)`               | filled shapes                                                                                                                                                                                                                                                                                                                                           |
| `blur(sheet, sigma)`                                                                        | a blurred copy, for glows; sigma in car units                                                                                                                                                                                                                                                                                                           |
| `sample(sheet, u, v)`                                                                       | the sheet read at per-texel `u` and `v` arrays                                                                                                                                                                                                                                                                                                          |
| `facingPlanes(car)`                                                                         | `{end, top}` masks: texels to draw from the front or back, or from above; the rest are sides                                                                                                                                                                                                                                                            |
| `await loadImage("uploads/logo.png")`                                                       | `{width, height, data}` RGBA                                                                                                                                                                                                                                                                                                                            |
| `sampleImage(image, s, t)`                                                                  | the image at fractions s (from left), t (from top) per texel; 4 values per texel, alpha 0 outside                                                                                                                                                                                                                                                       |
| `layers`, `layer(path)`                                                                     | template layer names, and the 2048x2048 mask of one                                                                                                                                                                                                                                                                                                     |

## Traced shapes and lettering

`trace_image` and `text_to_shapes` write `exports/<name>.json`: `{width, height, shapes: [{color, points, holes}]}`, points as
`[s, t]` fractions from the image's left and top, in drawing order. Use `width / height` to keep the proportions. Read it with
`await Bun.file("exports/<name>.json").json()`, map the points into car units (`t` grows downwards,
up grows upwards), and for each colour draw `lib.polygon(sheet, points)` then its holes with value 0.

## Rules

- Place anything painted on a real part (mirror, wing, endplate, arch, intake, number panel) from a
  measured feature (`arches`, `wing`, `frontWing`, `numbers`, `bodyHalf`, extents), not from fixed
  coordinates. Fixed positions are for free artwork (slashes, curtains, shards), in `car.canvas` space.
- A car may lack any feature: check for null and empty.
- Sponsor text and stickers follow what the user asks for. If they say nothing, treat lettering in
  concept art as placeholder and leave it out.

## Techniques

- `generate_image`, when you have it, is for artwork you cannot draw with shapes: mascots, textures, murals. Place
  the result with `design.ts`; it knows nothing of the car, so never ask it for a whole paint. Do not count on
  transparency: ask for a plain flat background and `remove_background`, or `trace_image` it for crisp shapes.
  Keep names, numbers and sponsors with `text_to_shapes`.
- Flat artwork and line art: draw it once on sheets in car units, then `sample` each texel in its
  facing plane. Sides: (long, up); top: (long, lat); ends: (lat, up). Use `car.lat` for u or v where
  lettering must not come out mirrored, and flip u on the left side (`car.lat < 0`).
- Glow: `sample` a `blur`red copy of the sheet and lay it under the crisp one.
- Clouds: `fbm` at positions displaced by more `fbm`, using `sqrt(lat^2 + 0.04^2)` for lat so that
  they flow over the centre line.
- Cracked plates: the two nearest of many seeds (`nearest(seeds).query(points, 2)`); seeds placed
  from `car.p` have mirrored twins.
- Multiply dots, stars and thin lines by `car.sharp`: at guessed positions fine detail turns into
  broad stripes.
- Test `Math.abs` of normals: some panels' normals point inward.

## Checking

`build_paint` reports:

- `missed`: paintable texels with no position, painted plain carbon. Green in the overlay.
- `mirror`: left/right colour difference, 0..255. The median should be near 0 unless the design is
  meant to differ; template trim raises the mean and p90.

To check the finish, compare the metallic and rough values you set; `car_spec.tga` has metallic in
red and roughness in green.

## Example

A dark car with a slash across it, rings round the arches and number plates.

```ts
export const CARBON = [23, 24, 28];

export default function (car: any, lib: any) {
  const { rgb, span, lay, AA } = lib;
  const colour = lib.fill(car.count, rgb("14123A"));
  const metallic = new Float32Array(car.count).fill(40);

  // A slash, laid out in a space of round numbers and stretched to fit the car.
  const at = car.canvas({ long: [-1.6, 1.6], half: 0.65, up: [-0.1, 0.6] })(car.p);
  lay(colour, (i: number) => span(at[i * 3] - 0.9 * at[i * 3 + 2], -0.45, 0.05), rgb("E8442E"));

  // A ring round each wheel arch, on the flanks.
  for (const arch of car.arches)
    lay(
      colour,
      (i: number) => {
        const long = car.p[i * 3],
          lat = car.p[i * 3 + 1],
          up = car.p[i * 3 + 2];
        if (lat < 0.7 * car.half) return 0;
        const r = Math.hypot(long - arch.long, up - arch.up);
        return span(r, arch.radius + 0.01, arch.radius + 0.035, AA);
      },
      rgb("F2F2F2"),
    );

  // The wing and its endplates, where the car has them.
  lay(colour, car.wingPlane, lib.weave(car.y, car.x, CARBON));
  lay(colour, car.endplate, rgb("E8442E"));

  lib.numberPlates(colour, car, { plate: rgb("F2F2F2"), border: rgb("E8442E"), width: 0.015, margin: [0.03, 0.02] });
  return { colour, metallic, rough: 45 };
}
```
