"""Drive iRacing on this Windows PC, standing in for the VNC and SSH connection.

The capture scripts use screen positions measured on a desktop where the iRacing window
covered REFERENCE_WINDOW. The window is given that size here, and positions are shifted to
wherever it now is.
"""
import ctypes
import hashlib
import shutil
import time
from contextlib import contextmanager
from ctypes import wintypes
from pathlib import Path

REFERENCE_WINDOW = (0, 0, 1920, 1032)  # x, y, width, height of the visible window frame
MIN_SCREEN = (1920, 1080)
WHEEL = {4: 1, 5: -1}  # VNC's wheel buttons, as scroll steps
PROCESS_PREFIX = "iracingui"
FOCUS_TIMEOUT = 30


class Windows:
    """The few Win32 calls needed to find, size and watch the iRacing window."""

    def __init__(self) -> None:
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self.dwmapi = ctypes.WinDLL("dwmapi")
        self.shell32 = ctypes.WinDLL("shell32")
        self.enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        for function, result, arguments in (
            (self.user32.EnumWindows, wintypes.BOOL, [self.enum_proc, wintypes.LPARAM]),
            (self.user32.IsWindowVisible, wintypes.BOOL, [wintypes.HWND]),
            (self.user32.GetWindowThreadProcessId, wintypes.DWORD,
             [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]),
            (self.user32.GetWindowRect, wintypes.BOOL, [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]),
            (self.user32.ShowWindow, wintypes.BOOL, [wintypes.HWND, ctypes.c_int]),
            (self.user32.SetForegroundWindow, wintypes.BOOL, [wintypes.HWND]),
            (self.user32.GetForegroundWindow, wintypes.HWND, []),
            (self.user32.SetWindowPos, wintypes.BOOL,
             [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int,
              ctypes.c_int, wintypes.UINT]),
            (self.kernel32.OpenProcess, wintypes.HANDLE, [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]),
            (self.kernel32.QueryFullProcessImageNameW, wintypes.BOOL,
             [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]),
            (self.kernel32.CloseHandle, wintypes.BOOL, [wintypes.HANDLE]),
        ):
            function.restype, function.argtypes = result, arguments
        # Without this, sizes and positions are scaled behind our back on high-DPI screens.
        self.user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        self.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # per monitor, v2

    def folder(self, number: int, name: str) -> Path:
        buffer = ctypes.create_unicode_buffer(wintypes.MAX_PATH)
        if self.shell32.SHGetFolderPathW(None, number, None, 0, buffer):
            raise RuntimeError(f"cannot find the {name} folder")
        return Path(buffer.value)

    def documents(self) -> Path:
        return self.folder(0x05, "Documents")

    def desktop(self) -> Path:
        return self.folder(0x10, "Desktop")

    def screen_size(self) -> tuple[int, int]:
        return self.user32.GetSystemMetrics(0), self.user32.GetSystemMetrics(1)

    def process_id(self, window: int) -> int:
        process = wintypes.DWORD()
        self.user32.GetWindowThreadProcessId(window, ctypes.byref(process))
        return process.value

    def process_name(self, window: int) -> str:
        handle = self.kernel32.OpenProcess(0x1000, False, self.process_id(window))  # query limited
        if not handle:
            return ""
        try:
            buffer = ctypes.create_unicode_buffer(32768)
            length = wintypes.DWORD(len(buffer))
            if not self.kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(length)):
                return ""
            return Path(buffer.value).name
        finally:
            self.kernel32.CloseHandle(handle)

    def windows(self) -> list[int]:
        found = []

        def add(window, _):
            if self.user32.IsWindowVisible(window):
                found.append(window)
            return True

        self.user32.EnumWindows(self.enum_proc(add), 0)
        return found

    def rect(self, window: int) -> tuple[int, int, int, int]:
        rect = wintypes.RECT()
        if not self.user32.GetWindowRect(window, ctypes.byref(rect)):
            raise ctypes.WinError(ctypes.get_last_error())
        return rect.left, rect.top, rect.right, rect.bottom

    def frame(self, window: int) -> tuple[int, int, int, int]:
        """The visible frame, without the invisible resize borders GetWindowRect includes."""
        rect = wintypes.RECT()
        if self.dwmapi.DwmGetWindowAttribute(
                wintypes.HWND(window), 9, ctypes.byref(rect), ctypes.sizeof(rect)):
            return self.rect(window)
        return rect.left, rect.top, rect.right, rect.bottom

    def dpi(self, window: int) -> int:
        return self.user32.GetDpiForWindow(wintypes.HWND(window))

    def find(self, prefix: str) -> int:
        matches, names = [], set()
        for window in self.windows():
            name = self.process_name(window)
            names.add(name)
            if name.casefold().startswith(prefix.casefold()):
                left, top, right, bottom = self.rect(window)
                matches.append(((right - left) * (bottom - top), window))
        if not matches:
            raise RuntimeError(
                f"no window of a program named {prefix}*; start the iRacing UI. Programs with "
                f"windows: {', '.join(sorted(filter(None, names)))}")
        return max(matches)[1]

    def prepare(self, window: int) -> tuple[int, int]:
        """Move and resize the window to the reference, bring it forward, return its frame origin."""
        width, height = self.screen_size()
        if width < MIN_SCREEN[0] or height < MIN_SCREEN[1]:
            raise RuntimeError(
                f"the main screen is {width}x{height}; at least {MIN_SCREEN[0]}x{MIN_SCREEN[1]} "
                "is needed")
        self.user32.ShowWindow(window, 9)  # SW_RESTORE, out of minimized, maximized or snapped
        time.sleep(0.5)
        x, y, wanted_width, wanted_height = REFERENCE_WINDOW
        # Twice: moving between screens can rescale the window and its borders.
        for _ in range(2):
            outer, inner = self.rect(window), self.frame(window)
            left, top, right, bottom = (a - b for a, b in zip(outer, inner))
            if not self.user32.SetWindowPos(
                    window, None, x + left, y + top,
                    wanted_width + right - left, wanted_height + bottom - top, 0x0004):  # NOZORDER
                raise ctypes.WinError(ctypes.get_last_error())
            time.sleep(1.0)
        if self.dpi(window) != 96:
            raise RuntimeError(
                "set the main screen's scaling to 100% in Windows display settings, then restart iRacing")
        inner = self.frame(window)
        size = inner[2] - inner[0], inner[3] - inner[1]
        if size != (wanted_width, wanted_height):
            raise RuntimeError(
                f"could not resize the iRacing window: it is {size[0]}x{size[1]}, "
                f"not {wanted_width}x{wanted_height}")
        self.user32.SetForegroundWindow(window)
        time.sleep(0.5)
        return inner[0], inner[1]


class LocalClient:
    """The parts of vncdotool's client the capture scripts use, acting on this PC."""

    def __init__(self, system=None, mouse=None, keyboard=None, grab=None) -> None:
        if mouse is None:
            from PIL import ImageGrab
            from pynput.keyboard import Controller as Keyboard
            from pynput.mouse import Button, Controller as Mouse
            system = Windows()
            mouse, keyboard = Mouse(), Keyboard()
            self.left = Button.left
            grab = ImageGrab.grab
        else:
            self.left = "left"
        self.system, self.mouse, self.keyboard, self.grab = system, mouse, keyboard, grab
        self.reference_window = REFERENCE_WINDOW
        self.window = system.find(PROCESS_PREFIX)
        self.process = system.process_id(self.window)
        origin = system.prepare(self.window)
        self.offset = origin[0] - REFERENCE_WINDOW[0], origin[1] - REFERENCE_WINDOW[1]
        self.focus()

    def focus(self) -> None:
        """Bring the iRacing window forward, asking the user if Windows will not."""
        self.system.user32.SetForegroundWindow(self.window)
        time.sleep(0.5)
        # Windows may refuse to bring another program forward; the user can.
        if not self.in_front():
            print("click the title bar of the iRacing window", flush=True)
            deadline = time.monotonic() + FOCUS_TIMEOUT
            while not self.in_front() and time.monotonic() < deadline:
                time.sleep(0.5)
        self.require_focus()

    def in_front(self) -> bool:
        front = self.system.user32.GetForegroundWindow()
        return bool(front) and self.system.process_id(front) == self.process

    def require_focus(self) -> None:
        """Never type, click or capture while another program is in front."""
        if not self.in_front():
            raise RuntimeError("the iRacing window is no longer in front; run again")

    def mouseMove(self, x: int, y: int) -> None:
        self.require_focus()
        self.mouse.position = (x + self.offset[0], y + self.offset[1])

    def mouseDown(self, button: int) -> None:
        self.require_focus()
        if button in WHEEL:  # the notch is sent on release
            return
        self.mouse.press(self.left)

    def mouseUp(self, button: int) -> None:
        if button in WHEEL:
            self.require_focus()
            self.mouse.scroll(0, WHEEL[button])
        else:
            # Always release, or an aborted drag would leave the button held.
            self.mouse.release(self.left)

    def keyPress(self, character: str) -> None:
        self.require_focus()
        self.keyboard.type(character)

    def captureRegion(self, path: str, x: int, y: int, width: int, height: int) -> None:
        self.require_focus()
        left, top = x + self.offset[0], y + self.offset[1]
        self.grab(bbox=(left, top, left + width, top + height), all_screens=True).save(path)

    def disconnect(self) -> None:
        pass


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


@contextmanager
def temporary_paint(paint: Path, paint_dir: str, customer: int, root: Path | None = None,
                    name: str = "car_{}.tga"):
    """sweep_capture.temporary_paint for paint files on this PC."""
    root = root or Windows().documents() / "iRacing" / "paint"
    if not root.is_dir():
        raise SystemExit(f"{root} does not exist; is iRacing installed for this Windows user?")
    directory = root / paint_dir
    target = directory / name.format(customer)
    backup = target.with_name(f"{target.name}.bak")
    staged = target.with_name(f".{target.name}.irpaint")
    if backup.exists():
        raise SystemExit(
            f"refusing: {backup} already exists, probably from an interrupted run. It is your own "
            f"paint: delete {target.name} beside it, rename it to {target.name}, then run again")
    original = digest(target) if target.exists() else None
    created_dir = not directory.exists()
    digests = set()

    def install(source: Path) -> None:
        digests.add(digest(source))
        shutil.copyfile(source, staged)
        for attempt in range(20):  # iRacing may be reading the current paint
            try:
                staged.replace(target)
                return
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(0.25)

    try:
        directory.mkdir(exist_ok=True)
        if original:
            target.rename(backup)
            print(f"existing paint renamed to {backup}", flush=True)
        install(paint)
        yield install
    finally:
        staged.unlink(missing_ok=True)
        if target.exists() and digest(target) in digests:
            target.unlink()
        if original:
            if backup.exists():
                backup.rename(target)  # fails on Windows rather than overwrite
            if not target.exists() or digest(target) != original:
                raise RuntimeError(f"{target} does not match your original paint; check {backup}")
            print("original paint restored and verified", flush=True)
        elif created_dir and directory.exists() and not any(directory.iterdir()):
            directory.rmdir()
