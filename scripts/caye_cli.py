#!/usr/bin/env python3
"""Reliable runner for the Caye CLI (`caye package ...`).

On Windows, caye.exe is a GUI-subsystem binary that writes CLI output to the
console screen buffer (CONOUT$) rather than a stdout pipe. This script allocates
or attaches to a hidden console, runs caye.exe inheriting it, and reads CONOUT$.

On WSL/Linux, run_caye() dispatches to a Windows Python interpreter running this
same script so caye.exe executes natively on Windows and receives Windows paths.

Usage (CLI):
  python scripts/caye_cli.py [--timeout=90] [--bin=C:\\path\\to\\caye.exe] package --help
Prints one JSON object to stdout: {"rc": ..., "stdout": ..., "stderr": ..., "args": [...]}.
"""

import json
import os
import platform
import re
import shutil
import subprocess
import sys

DEFAULT_CAYE_BIN = r"C:\Program Files\Caye Alpha\resources\binaries\caye.exe"
PATH_FLAGS = ("--dir", "--out", "--file", "--key")


def find_windows_python():
    env = os.environ.get("CAYE_WIN_PYTHON")
    if env:
        return env
    import glob
    patterns = [
        "/mnt/c/Users/*/AppData/Local/Python/pythoncore-*/python.exe",
        "/mnt/c/Users/*/AppData/Local/Programs/Python/Python*/python.exe",
    ]
    for pat in patterns:
        hits = sorted(glob.glob(pat), reverse=True)
        for h in hits:
            if "WindowsApps" not in h and os.path.isfile(h):
                return h
    py_launcher = "/mnt/c/Windows/py.exe"
    if os.path.isfile(py_launcher):
        return py_launcher
    raise RuntimeError(
        "Could not find a Windows Python interpreter for WSL -> caye.exe dispatch. "
        "Set CAYE_WIN_PYTHON to python.exe path."
    )


def find_caye_binary():
    env = os.environ.get("CAYE_BIN")
    if env:
        return env
    if os.path.isfile(DEFAULT_CAYE_BIN):
        return DEFAULT_CAYE_BIN
    which = shutil.which("caye.exe") or shutil.which("caye")
    if which:
        return which
    return DEFAULT_CAYE_BIN


def to_win_path(p):
    if re.match(r"^[A-Za-z]:[\\/]", p):
        return p.replace("/", "\\")
    m = re.match(r"^/mnt/([a-zA-Z])(/.*)?$", p)
    if m:
        rest = (m.group(2) or "/").replace("/", "\\")
        return m.group(1).upper() + ":" + rest
    return p


def _run_conout_native(caye_bin, args, timeout):
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.windll.kernel32
    user32 = ctypes.windll.user32

    GENERIC_READ = 0x80000000
    GENERIC_WRITE = 0x40000000
    FILE_SHARE_READ = 0x00000001
    FILE_SHARE_WRITE = 0x00000002
    FILE_SHARE_DELETE = 0x00000004
    OPEN_EXISTING = 3
    WIDTH = 30000
    HEIGHT = 5000

    class COORD(ctypes.Structure):
        _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]

    class SMALL_RECT(ctypes.Structure):
        _fields_ = [
            ("Left", ctypes.c_short),
            ("Top", ctypes.c_short),
            ("Right", ctypes.c_short),
            ("Bottom", ctypes.c_short),
        ]

    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.SetConsoleScreenBufferSize.argtypes = [wintypes.HANDLE, COORD]
    kernel32.SetConsoleWindowInfo.argtypes = [wintypes.HANDLE, wintypes.BOOL, ctypes.POINTER(SMALL_RECT)]
    kernel32.SetConsoleCursorPosition.argtypes = [wintypes.HANDLE, COORD]
    kernel32.FillConsoleOutputCharacterW.argtypes = [
        wintypes.HANDLE, wintypes.WCHAR, wintypes.DWORD, COORD, ctypes.POINTER(wintypes.DWORD),
    ]
    kernel32.ReadConsoleOutputCharacterW.argtypes = [
        wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, COORD, ctypes.POINTER(wintypes.DWORD),
    ]

    def read_screen(hout, max_rows):
        lines = []
        buf = ctypes.create_unicode_buffer(WIDTH + 2)
        read = wintypes.DWORD(0)
        last_nonempty = -1
        for y in range(0, max_rows):
            ok = kernel32.ReadConsoleOutputCharacterW(hout, buf, WIDTH, COORD(0, y), ctypes.byref(read))
            if not ok or read.value == 0:
                break
            s = buf[: read.value].rstrip(" \x00")
            lines.append(s)
            if s.strip():
                last_nonempty = y
        return "\n".join(lines[: last_nonempty + 1])

    rc = None
    out_text = ""
    err_text = ""
    allocated = False
    try:
        if not kernel32.GetConsoleWindow():
            allocated = bool(kernel32.AllocConsole())
        hwnd = kernel32.GetConsoleWindow()
        if hwnd:
            user32.ShowWindow(hwnd, 0)

        hout = kernel32.CreateFileW(
            "CONOUT$",
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            0,
            None,
        )
        invalid = wintypes.HANDLE(-1).value
        if not hout or hout == invalid:
            raise RuntimeError("Open CONOUT$ failed err=%d" % kernel32.GetLastError())
        try:
            kernel32.SetConsoleWindowInfo(hout, True, ctypes.byref(SMALL_RECT(0, 0, WIDTH - 1, HEIGHT - 1)))
            kernel32.SetConsoleScreenBufferSize(hout, COORD(WIDTH, HEIGHT))
            written = wintypes.DWORD(0)
            kernel32.FillConsoleOutputCharacterW(hout, " ", WIDTH * HEIGHT, COORD(0, 0), ctypes.byref(written))
            kernel32.SetConsoleCursorPosition(hout, COORD(0, 0))

            p = subprocess.Popen([caye_bin] + list(args), stdin=subprocess.DEVNULL, creationflags=0)
            try:
                rc = p.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                p.kill()
                try:
                    p.wait(timeout=5)
                except Exception:
                    pass
                rc = "TIMEOUT"
            import time
            time.sleep(0.2)
            out_text = read_screen(hout, HEIGHT)
        finally:
            kernel32.CloseHandle(hout)
    except Exception as e:
        err_text = repr(e)
    return {"rc": rc, "stdout": out_text, "stderr": err_text, "args": list(args)}


def _convert_args_for_windows(args):
    out = []
    i = 0
    while i < len(args):
        a = args[i]
        if a in PATH_FLAGS and i + 1 < len(args):
            out.append(a)
            out.append(to_win_path(os.path.abspath(args[i + 1])))
            i += 2
            continue
        matched_eq = False
        for f in PATH_FLAGS:
            if a.startswith(f + "="):
                val = a[len(f) + 1:]
                out.append(f + "=" + to_win_path(os.path.abspath(val)))
                matched_eq = True
                break
        if matched_eq:
            i += 1
            continue
        if a.startswith("/mnt/") and os.path.exists(a):
            out.append(to_win_path(a))
        else:
            out.append(a)
        i += 1
    return out


def run_caye(args, timeout=90.0, bin_path=None):
    args = list(args)
    bin_path = bin_path or find_caye_binary()
    if os.name == "nt":
        return _run_conout_native(bin_path, args, timeout)

    win_py = find_windows_python()
    self_win = to_win_path(os.path.abspath(__file__))
    bin_win = to_win_path(bin_path)
    cmd = [win_py, self_win, "--timeout=%s" % timeout, "--bin=%s" % bin_win] + _convert_args_for_windows(args)
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 45)
    raw = (proc.stdout or "").strip()
    if raw:
        try:
            return json.loads(raw)
        except ValueError:
            start = raw.find("{")
            if start >= 0:
                try:
                    obj, _ = json.JSONDecoder().raw_decode(raw[start:])
                    return obj
                except ValueError:
                    pass
    return {"rc": proc.returncode, "stdout": proc.stdout or "", "stderr": proc.stderr or ""}


def main():
    args = sys.argv[1:]
    timeout = 90.0
    bin_path = None
    while args and (args[0].startswith("--timeout=") or args[0].startswith("--bin=")):
        if args[0].startswith("--timeout="):
            timeout = float(args[0].split("=", 1)[1])
        else:
            bin_path = args[0].split("=", 1)[1]
        args = args[1:]
    out = run_caye(args, timeout=timeout, bin_path=bin_path)
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
