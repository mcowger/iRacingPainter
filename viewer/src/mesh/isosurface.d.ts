// The package ships no types. This is what shell.ts uses.
declare module "isosurface" {
  export function marchingCubes(
    dims: number[],
    potential: (x: number, y: number, z: number) => number,
  ): { positions: number[][]; cells: number[][] };
}
