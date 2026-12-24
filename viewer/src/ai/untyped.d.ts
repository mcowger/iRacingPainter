// These packages ship no types.
declare module "imagetracerjs";
declare module "opentype.js";
declare module "clipper-lib" {
  export interface PolyNode {
    Contour(): { X: number; Y: number }[];
    Childs(): PolyNode[];
  }
  const ClipperLib: any;
  export default ClipperLib;
}
