// The Win32 calls libnut does not offer: finding and sizing the iRacing window, user folders,
// typing any character, and reading the stop hotkey.
import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { basename, win32 } from "node:path";

export type Rect = [left: number, top: number, right: number, bottom: number];

const DOCUMENTS = 0x05;
const DESKTOP = 0x10;
const PER_MONITOR_AWARE_V2 = -4n;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const SW_RESTORE = 9;
const SWP_NOZORDER = 0x0004;
const INPUT_SIZE = 40;
const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x2;
const KEYEVENTF_UNICODE = 0x4;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_Q = 0x51;

const { i16, i32, u32, i64, bool } = FFIType;
const pointer = FFIType.ptr;

function load() {
  const user32 = dlopen("user32.dll", {
    FindWindowExW: { args: [pointer, pointer, pointer, pointer], returns: pointer },
    IsWindowVisible: { args: [pointer], returns: bool },
    GetWindowThreadProcessId: { args: [pointer, pointer], returns: u32 },
    GetWindowRect: { args: [pointer, pointer], returns: bool },
    ShowWindow: { args: [pointer, i32], returns: bool },
    SetForegroundWindow: { args: [pointer], returns: bool },
    GetForegroundWindow: { args: [], returns: pointer },
    SetWindowPos: { args: [pointer, pointer, i32, i32, i32, i32, u32], returns: bool },
    SetProcessDpiAwarenessContext: { args: [i64], returns: bool },
    GetDpiForWindow: { args: [pointer], returns: u32 },
    GetSystemMetrics: { args: [i32], returns: i32 },
    GetAsyncKeyState: { args: [i32], returns: i16 },
    SendInput: { args: [u32, pointer, i32], returns: u32 },
  }).symbols;
  const kernel32 = dlopen("kernel32.dll", {
    OpenProcess: { args: [u32, bool, u32], returns: pointer },
    QueryFullProcessImageNameW: { args: [pointer, u32, pointer, pointer], returns: bool },
    CloseHandle: { args: [pointer], returns: bool },
  }).symbols;
  const dwmapi = dlopen("dwmapi.dll", {
    DwmGetWindowAttribute: { args: [pointer, u32, pointer, u32], returns: i32 },
  }).symbols;
  const shell32 = dlopen("shell32.dll", {
    SHGetFolderPathW: { args: [pointer, i32, pointer, u32, pointer], returns: i32 },
  }).symbols;
  // Without this, sizes and positions are scaled behind our back on high-DPI screens.
  user32.SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2);
  return { user32, kernel32, dwmapi, shell32 };
}

export class Windows {
  private readonly api = load();

  private folder(id: number, name: string): string {
    const buffer = new Uint16Array(260);
    if (this.api.shell32.SHGetFolderPathW(null, id, null, 0, ptr(buffer))) {
      throw new Error(`cannot find the ${name} folder`);
    }
    return Buffer.from(buffer.buffer).toString("utf16le").split("\0")[0]!;
  }

  documents(): string {
    return this.folder(DOCUMENTS, "Documents");
  }

  desktop(): string {
    return this.folder(DESKTOP, "Desktop");
  }

  screenSize(): [number, number] {
    return [this.api.user32.GetSystemMetrics(0), this.api.user32.GetSystemMetrics(1)];
  }

  processId(window: Pointer): number {
    const id = new Uint32Array(1);
    this.api.user32.GetWindowThreadProcessId(window, ptr(id));
    return id[0]!;
  }

  processName(window: Pointer): string {
    const { OpenProcess, QueryFullProcessImageNameW, CloseHandle } = this.api.kernel32;
    const handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, this.processId(window));
    if (!handle) return "";
    try {
      const buffer = new Uint16Array(32768);
      const length = new Uint32Array([buffer.length]);
      if (!QueryFullProcessImageNameW(handle, 0, ptr(buffer), ptr(length))) return "";
      const path = Buffer.from(buffer.buffer, 0, length[0]! * 2).toString("utf16le");
      return basename(path.replaceAll(win32.sep, "/"));
    } finally {
      CloseHandle(handle);
    }
  }

  private windows(): Pointer[] {
    const found: Pointer[] = [];
    let window: Pointer | null = null;
    while ((window = this.api.user32.FindWindowExW(null, window, null, null) as Pointer | null)) {
      if (this.api.user32.IsWindowVisible(window)) found.push(window);
    }
    return found;
  }

  rect(window: Pointer): Rect {
    const rect = new Int32Array(4);
    if (!this.api.user32.GetWindowRect(window, ptr(rect))) {
      throw new Error("cannot read the window's position");
    }
    return [rect[0]!, rect[1]!, rect[2]!, rect[3]!];
  }

  /** The visible frame, without the invisible resize borders rect() includes. */
  frame(window: Pointer): Rect {
    const rect = new Int32Array(4);
    const failed = this.api.dwmapi.DwmGetWindowAttribute(
      window,
      DWMWA_EXTENDED_FRAME_BOUNDS,
      ptr(rect),
      rect.byteLength,
    );
    return failed ? this.rect(window) : [rect[0]!, rect[1]!, rect[2]!, rect[3]!];
  }

  /** The largest window of a program whose name starts with prefix. */
  find(prefix: string): Pointer {
    const names = new Set<string>();
    let best: Pointer | undefined;
    let bestArea = -1;
    for (const window of this.windows()) {
      const name = this.processName(window);
      names.add(name);
      if (!name.toLowerCase().startsWith(prefix.toLowerCase())) continue;
      const [left, top, right, bottom] = this.rect(window);
      const area = (right - left) * (bottom - top);
      if (area > bestArea) [best, bestArea] = [window, area];
    }
    if (best === undefined) {
      throw new Error(
        `no window of a program named ${prefix}*; start the iRacing UI. Programs with windows: ` +
          [...names].filter(Boolean).sort().join(", "),
      );
    }
    return best;
  }

  restore(window: Pointer): void {
    this.api.user32.ShowWindow(window, SW_RESTORE);
  }

  move(window: Pointer, x: number, y: number, width: number, height: number): void {
    if (!this.api.user32.SetWindowPos(window, null, x, y, width, height, SWP_NOZORDER)) {
      throw new Error("cannot move the iRacing window; run this as the same user as iRacing");
    }
  }

  dpi(window: Pointer): number {
    return this.api.user32.GetDpiForWindow(window);
  }

  bringForward(window: Pointer): void {
    this.api.user32.SetForegroundWindow(window);
  }

  /** The process of the window in front, or 0. */
  foregroundProcess(): number {
    const front = this.api.user32.GetForegroundWindow() as Pointer | null;
    return front ? this.processId(front) : 0;
  }

  /** Type text as Unicode, whatever the keyboard layout. */
  type(text: string): void {
    const inputs = new Uint8Array(INPUT_SIZE * 2);
    const view = new DataView(inputs.buffer);
    for (let i = 0; i < text.length; i++) {
      for (const [index, flags] of [0, KEYEVENTF_KEYUP].entries()) {
        const at = index * INPUT_SIZE;
        view.setUint32(at, INPUT_KEYBOARD, true);
        view.setUint16(at + 10, text.charCodeAt(i), true);
        view.setUint32(at + 12, KEYEVENTF_UNICODE | flags, true);
      }
      if (this.api.user32.SendInput(2, ptr(inputs), INPUT_SIZE) !== 2) {
        throw new Error("Windows blocked the typing");
      }
    }
  }

  stopKeyDown(): boolean {
    return [VK_CONTROL, VK_MENU, VK_Q].every((key) => this.api.user32.GetAsyncKeyState(key) & 0x8000);
  }
}

export type { Pointer };
