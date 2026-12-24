// The package ships types its "exports" field hides from TypeScript. This is what ocr.ts uses.
declare module "tesseract-wasm" {
  export interface OCREngine {
    loadModel(model: Uint8Array): void;
    setVariable(name: string, value: string): void;
    loadImage(image: ImageData): void;
    getText(): string;
  }
  export function createOCREngine(options: { wasmBinary: Uint8Array }): Promise<OCREngine>;
}
