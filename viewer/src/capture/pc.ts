// Mouse, keyboard and screen of the iRacing window on this PC.
import type { Picture } from "./image";
import { sleep } from "./interrupt";
import type { Pointer, Windows } from "./win32";

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Screen positions were measured with the iRacing window covering this.
export const REFERENCE_WINDOW: Region = { x: 0, y: 0, width: 1920, height: 1032 };
const MIN_SCREEN = [1920, 1080] as const;
const PROCESS_PREFIX = "iracingui";
const FOCUS_TIMEOUT = 30;
const WHEEL_NOTCH = 120;

/** What this uses of the libnut addon. */
interface Libnut {
  setMouseDelay(ms: number): void;
  moveMouse(x: number, y: number): void;
  mouseToggle(down: "down" | "up", button: "left"): void;
  scrollMouse(x: number, y: number): void;
  captureScreen(x: number, y: number, width: number, height: number): { byteWidth: number; image: Uint8Array };
}

export function loadLibnut(): Libnut {
  return require("@nut-tree-fork/libnut-win32/build/Release/libnut.node") as Libnut;
}

export class Pc {
  private readonly nut = loadLibnut();

  private constructor(
    private readonly system: Windows,
    private readonly window: Pointer,
    private readonly process: number,
    private readonly offset: { x: number; y: number },
  ) {
    this.nut.setMouseDelay(0);
  }

  /** Move and resize the iRacing window to the reference, and bring it forward. */
  static async connect(system: Windows): Promise<Pc> {
    const window = system.find(PROCESS_PREFIX);
    const [width, height] = system.screenSize();
    if (width < MIN_SCREEN[0] || height < MIN_SCREEN[1]) {
      throw new Error(`the main screen is ${width}x${height}; at least ${MIN_SCREEN.join("x")} is needed`);
    }
    system.restore(window); // out of minimized, maximized or snapped
    await sleep(0.5);
    const wanted = REFERENCE_WINDOW;
    // Twice: moving between screens can rescale the window and its borders.
    for (let i = 0; i < 2; i++) {
      const outer = system.rect(window);
      const inner = system.frame(window);
      const [left, top, right, bottom] = outer.map((edge, side) => edge - inner[side]!);
      system.move(
        window,
        wanted.x + left!,
        wanted.y + top!,
        wanted.width + right! - left!,
        wanted.height + bottom! - top!,
      );
      await sleep(1);
    }
    if (system.dpi(window) !== 96) {
      throw new Error("set the main screen's scaling to 100% in Windows display settings, then restart iRacing");
    }
    const [left, top, right, bottom] = system.frame(window);
    if (right - left !== wanted.width || bottom - top !== wanted.height) {
      throw new Error(
        `could not resize the iRacing window: it is ${right - left}x${bottom - top}, ` +
          `not ${wanted.width}x${wanted.height}`,
      );
    }
    const pc = new Pc(system, window, system.processId(window), {
      x: left - wanted.x,
      y: top - wanted.y,
    });
    await pc.focus();
    return pc;
  }

  private get inFront(): boolean {
    return this.system.foregroundProcess() === this.process;
  }

  /** Bring the iRacing window forward, asking the user if Windows will not. */
  private async focus(): Promise<void> {
    this.system.bringForward(this.window);
    await sleep(0.5);
    if (!this.inFront) {
      console.log("click the title bar of the iRacing window");
      const deadline = performance.now() + FOCUS_TIMEOUT * 1000;
      while (!this.inFront && performance.now() < deadline) await sleep(0.5);
    }
    this.requireFocus();
  }

  /** Never type, click or capture while another program is in front. */
  private requireFocus(): void {
    if (!this.inFront) throw new Error("the iRacing window is no longer in front; run again");
  }

  move(x: number, y: number): void {
    this.requireFocus();
    this.nut.moveMouse(x + this.offset.x, y + this.offset.y);
  }

  press(): void {
    this.requireFocus();
    this.nut.mouseToggle("down", "left");
  }

  /** Not focus-checked: an aborted drag would leave the button held. */
  release(): void {
    this.nut.mouseToggle("up", "left");
  }

  /** Turn the wheel one notch; down zooms out and scrolls down. */
  wheel(direction: "up" | "down"): void {
    this.requireFocus();
    this.nut.scrollMouse(0, direction === "up" ? WHEEL_NOTCH : -WHEEL_NOTCH);
  }

  type(text: string): void {
    this.requireFocus();
    this.system.type(text);
  }

  capture({ x, y, width, height }: Region): Picture {
    this.requireFocus();
    const bitmap = this.nut.captureScreen(x + this.offset.x, y + this.offset.y, width, height);
    const data = new Uint8Array(width * height * 3);
    const source = bitmap.image; // BGRA
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const from = row * bitmap.byteWidth + column * 4;
        const to = (row * width + column) * 3;
        data[to] = source[from + 2]!;
        data[to + 1] = source[from + 1]!;
        data[to + 2] = source[from]!;
      }
    }
    return { width, height, data };
  }
}
