import { closeSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Zip, ZipPassThrough } from "fflate";

import { encodePng, type Picture } from "./image";

export class CaptureDiagnostics {
  private readonly lines: string[] = [];
  private archive?: Zip;
  private fd?: number;
  private frame = 0;
  private readonly path: string;
  context = "setup";

  constructor(folder: string, car: string, version: string) {
    this.path = join(folder, `irpaint-${car}-debug-${Date.now()}.zip`);
    this.log(`${car} ${version}`);
  }

  log(message: string): void {
    const line = `${new Date().toISOString()} ${this.context}: ${message}`;
    this.lines.push(line);
    console.log(line);
  }

  private add(name: string, bytes: Uint8Array): void {
    if (!this.archive) {
      const fd = openSync(this.path, "wx");
      this.fd = fd;
      this.archive = new Zip((error, chunk) => {
        if (error) throw error;
        writeFileSync(fd, chunk);
      });
    }
    const entry = new ZipPassThrough(name);
    this.archive.add(entry);
    entry.push(bytes, true);
  }

  image(name: string, picture: Picture): void {
    this.add(`${this.context}/${++this.frame}-${name}.png`, encodePng(picture));
  }

  finish(failed = false): void {
    if (!failed && !this.archive) return;
    try {
      this.add("capture.log", new TextEncoder().encode(this.lines.join("\n") + "\n"));
      this.archive!.end();
    } finally {
      if (this.fd !== undefined) closeSync(this.fd);
    }
    console.log(`Capture diagnostics: ${this.path}`);
  }
}
