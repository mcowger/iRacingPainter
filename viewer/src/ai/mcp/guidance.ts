/** What a client can read and ask for: the design skill, references, car measurements and prompts. */
import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import skillFile from "../../livery/SKILL.md" with { type: "text" };
import type { Context } from "./context.ts";

const skill = skillFile as unknown as string;

/** The part of the built-in skill from one `##` heading up to another, or to the end. */
const section = (from: string, to?: string) =>
  skill.slice(skill.indexOf(`## ${from}\n`), to ? skill.indexOf(`## ${to}\n`) : undefined).trimEnd();

const DESIGN_API = section("design.ts", "Traced shapes and lettering");

// The built-in agent's image generator is not a tool of this server.
const TECHNIQUES = section("Rules").replace(/^- `generate_image`[\s\S]*?\n(?=- )/m, "");

const SKILL = `---
name: livery-design
description: Design an iRacing paint by writing design.ts, building it and checking the result. Use when asked to design, draw, adapt or change a livery, apply concept art to a car, find where things sit on a car, or check a paint.
---

# Designing a paint

You write a \`design.ts\` for one car, and irpaint turns it into the paint and its spec map. Create and edit
files with your own file tools. Paths given to irpaint's tools are relative to its workspace.

## Tools

| Tool             | What it does                                                                         |
| ---------------- | ------------------------------------------------------------------------------------ |
| \`list_cars\`      | car ids and names                                                                    |
| \`describe_car\`   | extents, body widths, wheel arches, wings, number panels and template layers         |
| \`build_paint\`    | runs a design and writes \`car.tga\`, \`car_spec.tga\`, \`report.json\` and previews        |
| \`render_paint\`   | a paint on the 3D car, from the views and zoom you choose                            |
| \`ortho_view\`     | flat unlit side views with rulers in car units, right over left                      |
| \`image_colors\`   | size and dominant colours of an image: take a palette from here, not by eye          |
| \`diff_images\`    | where two images differ                                                              |
| \`trace_image\`    | a logo or artwork as vector shapes                                                   |
| \`text_to_shapes\` | names, numbers and sponsors in any Google Font, as shapes                            |
| \`search_fonts\`   | Google Fonts families                                                                |
| \`edit_image\`     | crop, resize, blur, recolour, remove a background, composite                         |
| \`export_collage\` | renders and concept art in one picture                                               |

## Workflow

1. Find the car with \`list_cars\`, call \`describe_car\`, look at any concept art and take its palette with \`image_colors\`.
2. Write \`design.ts\`, call \`build_paint\` with it and an output folder, and look at the previews. Use a new
   output folder to keep an earlier build.
3. Compare the side views of the concept with \`ortho_view\`. It has no lighting, no spec map and no tyres or
   number plates in the way; grey gaps are surfaces the car's mesh lacks.
4. Change \`design.ts\`, rebuild, repeat.
5. Look at \`previews/missed.png\`: it shows surfaces the other previews do not.

A zoomed render draws the car differently from an unzoomed one and can lose thin parts, such as wing supports.
Use zoom to judge the paint on a panel, not the car's shape.

${DESIGN_API}

## Traced shapes and lettering

\`trace_image\` and \`text_to_shapes\` give \`{width, height, shapes: [{color, points, holes}]}\` as JSON, points as
\`[s, t]\` fractions from the image's left and top, in drawing order. Use \`width / height\` to keep the
proportions. Save it in the design's folder, read it with \`await Bun.file("name.json").json()\`, map the points
into car units (\`t\` grows downwards, up grows upwards), and for each colour draw \`lib.polygon(sheet, points)\`
then its holes with value 0. Paths inside \`design.ts\`, including \`lib.loadImage\`, are relative to the folder
of \`design.ts\`.

${TECHNIQUES}
`;

const COORDINATES = `# Coordinates

Positions are in car units, on three axes: long (+ towards the nose), lat (+ to the right) and up.
\`describe_car\` gives each car's extents, and \`ortho_view\` draws rulers in the same units.

- \`car.p\` and \`car.nrm\` hold position and normal per texel, three values each: long, lat, up.
- Both are folded onto the right side (lat >= 0), so a pattern drawn from them mirrors. \`car.lat\` is the
  signed lat: use it for lettering and anything else that must not mirror.
- \`car.canvas({long: [a, b], half, up: [c, d]})\` maps points into a layout space of your own, stretched to
  fit the car.
- Flat artwork: draw sides in (long, up), top in (long, lat) and ends in (lat, up). Flip u on the left side.
- \`[s, t]\` in traced shapes and \`lib.sampleImage\` are fractions from an image's left and top, so \`t\` grows
  downwards while up grows upwards.
`;

const SPEC_MAPS = `# Spec maps

A build writes \`car_spec.tga\` beside \`car.tga\`.

| Channel | Holds      | Set by                                      |
| ------- | ---------- | ------------------------------------------- |
| red     | metallic   | \`metallic\` in the design, 0..255            |
| green   | roughness  | \`rough\` in the design, 0..255               |
| blue    | clear coat | the car's template; a design cannot set it  |

\`metallic\` and \`rough\` are one number for the whole car or one value per texel (\`car.count\`), all finite.
The template's trim parts keep their own finish. Previews only approximate the finish, and \`ortho_view\` does
not show it, so check the values you set.
`;

const CAMERAS = `# Cameras

\`render_paint\` takes view names in \`views\`; without them it makes a contact sheet.

- Directions: \`front\`, \`front-right\`, \`right\`, \`rear-right\`, \`rear\`, \`rear-left\`, \`left\`, \`front-left\`.
- Heights: the name alone is low; add \`-mid\` or \`-high\`, such as \`front-right-mid\`.
- Also \`top\`, \`default\`, and captured view names such as \`orbit0_03\`.

\`zoom\` (1 to 4) magnifies the views you name, around \`focus\` \`{x, y}\`, given as fractions of the view from its
left and top. \`ortho_view\` gives flat side views instead of a camera.
`;

const REFERENCES = [
  [
    "design-api",
    "Design API",
    "What design.ts exports, and everything on car and lib",
    `# Design API\n\n${DESIGN_API}\n`,
  ],
  ["coordinates", "Coordinates", "Car units, axes, mirroring and artwork planes", COORDINATES],
  ["spec-maps", "Spec maps", "Metallic, roughness and clear coat", SPEC_MAPS],
  ["cameras", "Cameras", "View names and zoom for render_paint", CAMERAS],
] as const;

const READ_FIRST = "Read irpaint://skills/livery-design first and follow it.";

const prompt = (text: string) => ({
  messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
});

export function registerGuidance(server: McpServer, ctx: Context): void {
  const markdown = (name: string, uri: string, title: string, description: string, text: string) =>
    server.registerResource(name, uri, { title, description, mimeType: "text/markdown" }, () => ({
      contents: [{ uri, mimeType: "text/markdown", text }],
    }));

  markdown(
    "livery-design",
    "irpaint://skills/livery-design",
    "Livery design skill",
    "How to design an iRacing paint with irpaint",
    SKILL,
  );
  for (const [name, title, description, text] of REFERENCES)
    markdown(name, `irpaint://reference/${name}`, title, description, text);

  const json = (uri: string, value: unknown) => ({
    contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value) }],
  });

  server.registerResource(
    "cars",
    "irpaint://cars",
    { title: "Cars", description: "Car ids and names", mimeType: "application/json" },
    (uri) => json(uri.href, ctx.cars()),
  );
  server.registerResource(
    "car",
    new ResourceTemplate("irpaint://cars/{car}", {
      list: () => ({
        resources: ctx.cars().map(({ id, name }) => ({ uri: `irpaint://cars/${encodeURIComponent(id)}`, name })),
      }),
      complete: {
        car: (value) =>
          ctx
            .cars()
            .map(({ id }) => id)
            .filter((id) => id.startsWith(value)),
      },
    }),
    {
      title: "Car measurements",
      description: "A car's measurements and template layer names",
      mimeType: "application/json",
    },
    async (uri, { car }) =>
      json(uri.href, await ctx.engine.describeCar(ctx.car(decodeURIComponent(String(car))), ctx.env())),
  );

  server.registerPrompt(
    "design_livery",
    {
      title: "Design a livery",
      description: "Design a new paint for a car",
      argsSchema: {
        car: z.string().describe("Car id or name"),
        brief: z.string().describe("What the paint should look like"),
        concept: z.string().optional().describe("Concept art, as a path in the workspace"),
      },
    },
    ({ car, brief, concept }) =>
      prompt(
        `Design an iRacing paint for the car "${car}". ${READ_FIRST}\n\nBrief: ${brief}` +
          (concept ? `\nConcept art: ${concept}` : "") +
          "\n\nBuild it, check the renders against the brief, and refine it before saying it is done.",
      ),
  );
  server.registerPrompt(
    "refine_livery",
    {
      title: "Refine a livery",
      description: "Change an existing design",
      argsSchema: {
        car: z.string().describe("Car id or name"),
        design: z.string().describe("The design.ts to change, as a path in the workspace"),
        changes: z.string().describe("What to change"),
      },
    },
    ({ car, design, changes }) =>
      prompt(
        `Refine the paint in ${design} for the car "${car}". ${READ_FIRST}\n\nChanges: ${changes}` +
          "\n\nBuild into a new output folder, compare with the previous build, and keep everything else as it is.",
      ),
  );
  server.registerPrompt(
    "review_livery",
    {
      title: "Review a livery",
      description: "Check a built paint and report problems",
      argsSchema: {
        car: z.string().describe("Car id or name"),
        paint: z.string().describe("The built car.tga, as a path in the workspace"),
        concept: z.string().optional().describe("Concept art to compare with, as a path in the workspace"),
      },
    },
    ({ car, paint, concept }) =>
      prompt(
        `Review the paint ${paint} for the car "${car}". ${READ_FIRST}` +
          (concept ? `\nCompare it with the concept art ${concept}.` : "") +
          "\n\nRender it from several views, including the side views of ortho_view. Report missed or distorted " +
          "areas, mirrored or unreadable lettering and weak contrast, with a suggested fix for each. " +
          "Do not change the design.",
      ),
  );
}
