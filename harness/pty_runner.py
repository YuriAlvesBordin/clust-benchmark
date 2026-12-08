#!/usr/bin/env python3
"""
Cross-platform real pseudo-terminal (PTY) TUI runner for clust-benchmark.

Runs AI coding agents strictly in their interactive TUI inside:
  - Windows ConPTY (CreatePseudoConsole via ctypes)
  - POSIX PTY (pty.openpty + termios TIOCSWINSZ)

Measures first-render latency and PTY byte throughput, responds to terminal
queries (DSR/DA/OSC), handles workspace-trust prompts and multiline bracketed
paste, detects turn completion (hook done_file, session transcript watcher, or
quiescence), and exits the TUI gracefully.
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import queue
import re
import signal
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

if os.name == "nt":
    from ctypes import wintypes

ANSI_RE = re.compile(
    r"\x1b\[[0-?]*[ -/]*[@-~]"
    r"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
    r"|\x1b[@-_]"
    r"|\r"
)
SPINNER_RE = re.compile(r"[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷─━═│┃\s]+")
TRUST_RE = re.compile(
    r"(?i)(trust this folder|trust the files in this|do you trust|yes,\s*i trust|enter to confirm|safety check)"
)
CURSOR_MOVE_RE = re.compile(r"\x1b\[\d*[GC]")
TRUST_OPTION_RE = re.compile(r"^\s*(❯)?\s*(?:\d+[.)]\s*)?(\S.*?)\s*$")
TRUST_AFFIRMATIVE_RE = re.compile(r"(?i)^(yes|trust|allow|proceed|continue|sim)")
TRUST_NEGATIVE_RE = re.compile(r"(?i)^(no|exit|cancel|quit|decline|deny)")


def trust_menu_state(clean_text: str) -> tuple[int, int] | None:
    """(selected, affirmative) option indexes of the last rendered trust menu, or None if no menu.

    Only the last contiguous option block (ignoring blank lines) is considered, so stacked
    redraw frames do not confuse the selection.
    """
    blocks: list[list[tuple[bool, bool]]] = []
    cur: list[tuple[bool, bool]] = []
    for line in clean_text.splitlines():
        if not line.strip():
            continue
        opt = None
        m = TRUST_OPTION_RE.match(line)
        if m:
            text = m.group(2)
            if TRUST_AFFIRMATIVE_RE.match(text):
                opt = (bool(m.group(1)), True)
            elif TRUST_NEGATIVE_RE.match(text):
                opt = (bool(m.group(1)), False)
        if opt is not None:
            cur.append(opt)
        elif cur:
            blocks.append(cur)
            cur = []
    if cur:
        blocks.append(cur)
    menu = next((b for b in reversed(blocks) if any(a for _, a in b)), None)
    if menu is None:
        return None
    selected = next((i for i, (s, _) in enumerate(menu) if s), 0)
    target = next(i for i, (_, a) in enumerate(menu) if a)
    return selected, target


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def normalize_meaningful(text: str) -> str:
    cleaned = strip_ansi(text)
    cleaned = SPINNER_RE.sub(" ", cleaned).strip()
    return cleaned[-1500:]


class TerminalQueryResponder:
    """Detects VT terminal queries across chunk boundaries and emits replies."""

    def __init__(self, write_fn):
        self._write = write_fn
        self._tail = b""

    def feed(self, chunk: bytes) -> None:
        buf = self._tail + chunk
        for pattern, reply in (
            (b"\x1b[6n", b"\x1b[1;1R"),
            (b"\x1b[>0c", b"\x1b[>0;276;0c"),
            (b"\x1b[>c", b"\x1b[>0;276;0c"),
            (b"\x1b[0c", b"\x1b[?62;c"),
            (b"\x1b[c", b"\x1b[?62;c"),
            (b"\x1b]10;?", b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\"),
            (b"\x1b]11;?", b"\x1b]11;rgb:0000/0000/0000\x1b\\"),
        ):
            count = buf.count(pattern)
            for _ in range(count):
                try:
                    self._write(reply)
                except OSError:
                    pass
        self._tail = buf[-16:]


def check_clust_session_complete(watch_cfg: dict | None) -> bool:
    if not watch_cfg or watch_cfg.get("kind") != "clust_session":
        return False
    s_dir = Path(watch_cfg.get("dir", ""))
    if not s_dir.is_dir():
        return False
    started_s = float(watch_cfg.get("started_at_ms", 0)) / 1000.0 - 1.0
    candidates = []
    try:
        for p in s_dir.glob("*.json"):
            try:
                st = p.stat()
                if st.st_mtime >= started_s:
                    candidates.append((st.st_mtime, p))
            except OSError:
                continue
    except OSError:
        return False
    if not candidates:
        return False
    candidates.sort(key=lambda item: item[0], reverse=True)
    latest = candidates[0][1]
    try:
        data = json.loads(latest.read_text(encoding="utf-8"))
    except Exception:
        return False
    msgs = data.get("messages")
    if not isinstance(msgs, list) or not msgs:
        return False
    last = msgs[-1]
    if not isinstance(last, dict) or last.get("role") != "assistant":
        return False
    if last.get("tool_calls"):
        return False
    usage = data.get("usage") or {}
    has_usage = isinstance(usage, dict) and (usage.get("output_tokens", 0) or 0) > 0
    has_content = bool(last.get("content"))
    return has_usage or has_content


class PtyBackendBase:
    def start(self) -> None:
        raise NotImplementedError

    def write(self, data: bytes) -> None:
        raise NotImplementedError

    def read_chunk(self, timeout_s: float) -> bytes | None:
        raise NotImplementedError

    def poll_exit(self) -> int | None:
        raise NotImplementedError

    def terminate(self) -> None:
        raise NotImplementedError

    def close(self) -> None:
        raise NotImplementedError


if os.name == "nt":
    HPCON = ctypes.c_void_p
    HANDLE = wintypes.HANDLE
    DWORD = wintypes.DWORD
    BOOL = wintypes.BOOL
    LPVOID = ctypes.c_void_p
    SIZE_T = ctypes.c_size_t

    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
    EXTENDED_STARTUPINFO_PRESENT = 0x00080000
    CREATE_UNICODE_ENVIRONMENT = 0x00000400
    STARTF_USESTDHANDLES = 0x00000100
    STILL_ACTIVE = 259
    WAIT_OBJECT_0 = 0

    class COORD(ctypes.Structure):
        _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]

    class STARTUPINFOW(ctypes.Structure):
        _fields_ = [
            ("cb", DWORD),
            ("lpReserved", wintypes.LPWSTR),
            ("lpDesktop", wintypes.LPWSTR),
            ("lpTitle", wintypes.LPWSTR),
            ("dwX", DWORD),
            ("dwY", DWORD),
            ("dwXSize", DWORD),
            ("dwYSize", DWORD),
            ("dwXCountChars", DWORD),
            ("dwYCountChars", DWORD),
            ("dwFillAttribute", DWORD),
            ("dwFlags", DWORD),
            ("wShowWindow", wintypes.WORD),
            ("cbReserved2", wintypes.WORD),
            ("lpReserved2", ctypes.POINTER(ctypes.c_byte)),
            ("hStdInput", HANDLE),
            ("hStdOutput", HANDLE),
            ("hStdError", HANDLE),
        ]

    class STARTUPINFOEXW(ctypes.Structure):
        _fields_ = [
            ("StartupInfo", STARTUPINFOW),
            ("lpAttributeList", LPVOID),
        ]

    class PROCESS_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("hProcess", HANDLE),
            ("hThread", HANDLE),
            ("dwProcessId", DWORD),
            ("dwThreadId", DWORD),
        ]

    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)

    _k32.CreatePipe.argtypes = [ctypes.POINTER(HANDLE), ctypes.POINTER(HANDLE), LPVOID, DWORD]
    _k32.CreatePipe.restype = BOOL

    _k32.CreatePseudoConsole.argtypes = [COORD, HANDLE, HANDLE, DWORD, ctypes.POINTER(HPCON)]
    _k32.CreatePseudoConsole.restype = ctypes.c_long

    _k32.ClosePseudoConsole.argtypes = [HPCON]
    _k32.ClosePseudoConsole.restype = None

    _k32.InitializeProcThreadAttributeList.argtypes = [
        LPVOID,
        DWORD,
        DWORD,
        ctypes.POINTER(SIZE_T),
    ]
    _k32.InitializeProcThreadAttributeList.restype = BOOL

    _k32.UpdateProcThreadAttribute.argtypes = [
        LPVOID,
        DWORD,
        SIZE_T,
        LPVOID,
        SIZE_T,
        LPVOID,
        LPVOID,
    ]
    _k32.UpdateProcThreadAttribute.restype = BOOL

    _k32.DeleteProcThreadAttributeList.argtypes = [LPVOID]
    _k32.DeleteProcThreadAttributeList.restype = None

    _k32.CreateProcessW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.LPWSTR,
        LPVOID,
        LPVOID,
        BOOL,
        DWORD,
        LPVOID,
        wintypes.LPCWSTR,
        ctypes.POINTER(STARTUPINFOEXW),
        ctypes.POINTER(PROCESS_INFORMATION),
    ]
    _k32.CreateProcessW.restype = BOOL

    _k32.ReadFile.argtypes = [HANDLE, LPVOID, DWORD, ctypes.POINTER(DWORD), LPVOID]
    _k32.ReadFile.restype = BOOL

    _k32.WriteFile.argtypes = [HANDLE, LPVOID, DWORD, ctypes.POINTER(DWORD), LPVOID]
    _k32.WriteFile.restype = BOOL

    _k32.WaitForSingleObject.argtypes = [HANDLE, DWORD]
    _k32.WaitForSingleObject.restype = DWORD

    _k32.GetExitCodeProcess.argtypes = [HANDLE, ctypes.POINTER(DWORD)]
    _k32.GetExitCodeProcess.restype = BOOL

    _k32.TerminateProcess.argtypes = [HANDLE, wintypes.UINT]
    _k32.TerminateProcess.restype = BOOL

    _k32.CloseHandle.argtypes = [HANDLE]
    _k32.CloseHandle.restype = BOOL

    class WinConPtyBackend(PtyBackendBase):
        def __init__(self, cmd: str, args: list[str], cwd: str, env: dict[str, str], cols: int, rows: int):
            self.cmd = cmd
            self.args = args
            self.cwd = cwd
            self.env = env
            self.cols = cols
            self.rows = rows
            self._h_in_read = HANDLE()
            self._h_in_write = HANDLE()
            self._h_out_read = HANDLE()
            self._h_out_write = HANDLE()
            self._hpc = HPCON()
            self._attr_buf = None
            self._pi = PROCESS_INFORMATION()
            self._q: queue.Queue[bytes | None] = queue.Queue()
            self._reader: threading.Thread | None = None
            self._closed = False
            self._exit_code: int | None = None

        def start(self) -> None:
            if not _k32.CreatePipe(ctypes.byref(self._h_in_read), ctypes.byref(self._h_in_write), None, 0):
                raise ctypes.WinError(ctypes.get_last_error())
            if not _k32.CreatePipe(ctypes.byref(self._h_out_read), ctypes.byref(self._h_out_write), None, 0):
                raise ctypes.WinError(ctypes.get_last_error())

            size = COORD(self.cols, self.rows)
            hr = _k32.CreatePseudoConsole(size, self._h_in_read, self._h_out_write, 0, ctypes.byref(self._hpc))
            if hr != 0:
                raise OSError(f"CreatePseudoConsole failed with HRESULT 0x{hr & 0xFFFFFFFF:08x}")

            attr_size = SIZE_T(0)
            _k32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(attr_size))
            self._attr_buf = ctypes.create_string_buffer(attr_size.value)
            if not _k32.InitializeProcThreadAttributeList(self._attr_buf, 1, 0, ctypes.byref(attr_size)):
                raise ctypes.WinError(ctypes.get_last_error())

            # Note: PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE expects the HPCON handle value, not &hpc.
            if not _k32.UpdateProcThreadAttribute(
                self._attr_buf,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                self._hpc,
                ctypes.sizeof(HPCON),
                None,
                None,
            ):
                raise ctypes.WinError(ctypes.get_last_error())

            si_ex = STARTUPINFOEXW()
            si_ex.StartupInfo.cb = ctypes.sizeof(STARTUPINFOEXW)
            si_ex.StartupInfo.dwFlags = STARTF_USESTDHANDLES
            si_ex.lpAttributeList = ctypes.cast(self._attr_buf, LPVOID)

            argv = [self.cmd, *self.args]
            if self.cmd.lower().endswith((".cmd", ".bat")):
                argv = ["cmd.exe", "/c", self.cmd, *self.args]
            cmdline = subprocess.list2cmdline(argv)
            cmd_buf = ctypes.create_unicode_buffer(cmdline)

            env_pairs = sorted(self.env.items(), key=lambda kv: kv[0].upper())
            env_str = "".join(f"{k}={v}\0" for k, v in env_pairs if "\0" not in k and "\0" not in v) + "\0"
            env_bytes = env_str.encode("utf-16-le")
            env_buf = ctypes.create_string_buffer(env_bytes)

            ok = _k32.CreateProcessW(
                None,
                cmd_buf,
                None,
                None,
                False,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                env_buf,
                self.cwd,
                ctypes.byref(si_ex),
                ctypes.byref(self._pi),
            )
            if not ok:
                raise ctypes.WinError(ctypes.get_last_error())

            # Close child-side pipe handles in parent immediately so EOF propagates when child/ConPTY closes.
            for h_attr in ("_h_in_read", "_h_out_write"):
                h = getattr(self, h_attr)
                if h and h.value:
                    _k32.CloseHandle(h)
                    setattr(self, h_attr, HANDLE())

            def _read_loop():
                buf = ctypes.create_string_buffer(4096)
                nread = DWORD(0)
                try:
                    while True:
                        ok_r = _k32.ReadFile(self._h_out_read, buf, 4096, ctypes.byref(nread), None)
                        if not ok_r or nread.value == 0:
                            break
                        self._q.put(bytes(buf[: nread.value]))
                finally:
                    self._q.put(None)

            self._reader = threading.Thread(target=_read_loop, daemon=True)
            self._reader.start()

        def write(self, data: bytes) -> None:
            if self._closed or not self._h_in_write or not self._h_in_write.value or not data:
                return
            total = 0
            while total < len(data):
                chunk = data[total:]
                written = DWORD(0)
                buf = ctypes.create_string_buffer(chunk, len(chunk))
                ok = _k32.WriteFile(self._h_in_write, buf, len(chunk), ctypes.byref(written), None)
                if not ok:
                    raise OSError(f"WriteFile to ConPTY failed: {ctypes.get_last_error()}")
                if written.value == 0:
                    break
                total += written.value

        def read_chunk(self, timeout_s: float) -> bytes | None:
            try:
                return self._q.get(timeout=timeout_s)
            except queue.Empty:
                return b""

        def poll_exit(self) -> int | None:
            if self._exit_code is not None:
                return self._exit_code
            if not self._pi.hProcess:
                return None
            wait_res = _k32.WaitForSingleObject(self._pi.hProcess, 0)
            if wait_res != WAIT_OBJECT_0:
                return None
            code = DWORD(0)
            if _k32.GetExitCodeProcess(self._pi.hProcess, ctypes.byref(code)):
                if code.value != STILL_ACTIVE:
                    self._exit_code = int(code.value)
                    return self._exit_code
            return 0

        def terminate(self) -> None:
            if self._pi.hProcess and self.poll_exit() is None:
                _k32.TerminateProcess(self._pi.hProcess, 0)

        def close(self) -> None:
            if self._closed:
                return
            self._closed = True
            if self._hpc and self._hpc.value:
                try:
                    _k32.ClosePseudoConsole(self._hpc)
                except Exception:
                    pass
                self._hpc = HPCON()
            if self._reader and self._reader.is_alive():
                self._reader.join(timeout=1.0)
            for h_attr in ("_h_in_write", "_h_out_read", "_h_in_read", "_h_out_write"):
                h = getattr(self, h_attr, None)
                if h and h.value:
                    _k32.CloseHandle(h)
                    setattr(self, h_attr, HANDLE())
            if self._attr_buf is not None:
                _k32.DeleteProcThreadAttributeList(self._attr_buf)
                self._attr_buf = None
            for p_attr in ("hThread", "hProcess"):
                h = getattr(self._pi, p_attr, None)
                if h:
                    _k32.CloseHandle(h)
                    setattr(self._pi, p_attr, None)


class PosixPtyBackend(PtyBackendBase):
    def __init__(self, cmd: str, args: list[str], cwd: str, env: dict[str, str], cols: int, rows: int):
        self.cmd = cmd
        self.args = args
        self.cwd = cwd
        self.env = env
        self.cols = cols
        self.rows = rows
        self._master_fd: int | None = None
        self._proc: subprocess.Popen | None = None
        self._closed = False

    def start(self) -> None:
        import fcntl
        import pty
        import termios

        master_fd, slave_fd = pty.openpty()
        winsize = struct.pack("HHHH", self.rows, self.cols, 0, 0)
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)
        try:
            self._proc = subprocess.Popen(
                [self.cmd, *self.args],
                cwd=self.cwd,
                env=self.env,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                start_new_session=True,
                close_fds=True,
            )
        finally:
            os.close(slave_fd)
        self._master_fd = master_fd
        os.set_blocking(self._master_fd, False)

    def write(self, data: bytes) -> None:
        if self._closed or self._master_fd is None or not data:
            return
        view = memoryview(data)
        while len(view) > 0:
            try:
                n = os.write(self._master_fd, view)
                view = view[n:]
            except BlockingIOError:
                time.sleep(0.01)

    def read_chunk(self, timeout_s: float) -> bytes | None:
        import select

        if self._master_fd is None:
            return None
        rlist, _, _ = select.select([self._master_fd], [], [], timeout_s)
        if not rlist:
            return b""
        try:
            chunk = os.read(self._master_fd, 4096)
            return chunk if chunk else None
        except OSError:
            return None

    def poll_exit(self) -> int | None:
        if self._proc is None:
            return None
        return self._proc.poll()

    def terminate(self) -> None:
        if self._proc is None or self._proc.poll() is not None:
            return
        try:
            os.killpg(os.getpgid(self._proc.pid), signal.SIGTERM)
        except Exception:
            try:
                self._proc.terminate()
            except Exception:
                pass
        for _ in range(10):
            if self._proc.poll() is not None:
                return
            time.sleep(0.1)
        try:
            os.killpg(os.getpgid(self._proc.pid), signal.SIGKILL)
        except Exception:
            try:
                self._proc.kill()
            except Exception:
                pass

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._master_fd is not None:
            try:
                os.close(self._master_fd)
            except OSError:
                pass
            self._master_fd = None


def build_backend(cmd: str, args: list[str], cwd: str, env: dict[str, str], cols: int, rows: int) -> PtyBackendBase:
    merged_env = dict(os.environ)
    merged_env.update({str(k): str(v) for k, v in (env or {}).items()})
    merged_env.setdefault("TERM", "xterm-256color")
    merged_env.setdefault("COLORTERM", "truecolor")
    merged_env.setdefault("FORCE_COLOR", "1")
    if os.name == "nt":
        return WinConPtyBackend(cmd, args, cwd, merged_env, cols, rows)
    return PosixPtyBackend(cmd, args, cwd, merged_env, cols, rows)


def read_proxy_state(path: str | None) -> tuple[int, float] | None:
    """Reads the proxy state file; returns None when absent or not yet readable (keep last value)."""
    if not path:
        return None
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return int(data.get("in_flight") or 0), float(data.get("excluded_s") or 0.0)
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def run_tui_session(spec: dict) -> dict:
    cmd = spec["cmd"]
    args = [str(a) for a in spec.get("args", [])]
    cwd = spec.get("cwd") or os.getcwd()
    env = spec.get("env") or {}
    cols = int(spec.get("cols", 120))
    rows = int(spec.get("rows", 40))
    timeout_s = float(spec.get("timeout_s", 600))
    prompt_paste = spec.get("prompt_paste")
    bracketed_paste = bool(spec.get("bracketed_paste", True))
    prompt_delay_s = float(spec.get("prompt_delay_s", 1.8))
    auto_trust = bool(spec.get("auto_trust", True))
    done_file = spec.get("done_file")
    session_watch = spec.get("session_watch")
    idle_seconds = float(spec.get("idle_seconds", 25))
    min_runtime_s = float(spec.get("min_runtime_s", 8))
    workspace_dir = spec.get("workspace_dir") or cwd
    exit_sequences = spec.get("exit_sequences") or ["\x1b", "/exit\r", "\x03\x03", "\x04"]
    transcript_file = spec.get("transcript_file")
    proxy_state_file = spec.get("proxy_state_file")
    # Proxy state: {"in_flight": int, "excluded_s": float}. While a generation request is in flight the
    # agent is never killed (no idle nor timeout), and the deadline is extended by the excluded API time.
    proxy_in_flight = 0
    proxy_excluded_s = 0.0

    backend = build_backend(cmd, args, cwd, env, cols, rows)
    responder = TerminalQueryResponder(backend.write)

    t0 = time.monotonic()
    first_render_ms: float | None = None
    first_render_t: float | None = None
    pty_bytes = 0
    raw_chunks: list[bytes] = []
    recent_text = ""
    last_meaningful = ""
    last_meaningful_change_t = t0

    prompt_submitted = prompt_paste is None
    prompt_submitted_at: float | None = t0 if prompt_paste is None else None
    paste_sent = False
    paste_sent_at: float | None = None
    trust_presses = 0
    last_trust_t = 0.0
    trust_seen_t: float | None = None
    trust_navs = 0
    last_nav_t = 0.0

    session_complete_since: float | None = None
    done_file_since: float | None = None
    completion_reason: str | None = None
    timed_out = False
    turn_wall_s: float | None = None

    # Live copy of the agent screen (follow with `tail -f`); rewritten in full at the end.
    live = None
    if transcript_file:
        Path(transcript_file).parent.mkdir(parents=True, exist_ok=True)
        live = open(transcript_file, "wb", buffering=0)

    backend.start()
    try:
        while True:
            now = time.monotonic()
            chunk = backend.read_chunk(0.15)
            now = time.monotonic()

            if chunk is None:
                break

            if chunk:
                pty_bytes += len(chunk)
                raw_chunks.append(chunk)
                if live:
                    live.write(chunk)
                responder.feed(chunk)
                if first_render_ms is None:
                    first_render_ms = round((now - t0) * 1000.0, 1)
                    first_render_t = now
                decoded = chunk.decode("utf-8", errors="replace")
                recent_text = (recent_text + decoded)[-12000:]
                meaningful = normalize_meaningful(recent_text)
                if meaningful != last_meaningful:
                    last_meaningful = meaningful
                    last_meaningful_change_t = now


            # Trust prompt: move the ❯ cursor one step at a time and re-check the newest frame,
            # pressing Enter only when the affirmative option is the selected one.
            if auto_trust and trust_presses < 3 and recent_text:
                tail_clean = strip_ansi(CURSOR_MOVE_RE.sub(" ", recent_text[-2500:]))
                if TRUST_RE.search(tail_clean):
                    if trust_seen_t is None:
                        trust_seen_t = now
                    menu = trust_menu_state(tail_clean)
                    try:
                        if menu is None:
                            # No option menu rendered within 0.5s: legacy Enter-only confirm.
                            if (now - trust_seen_t) >= 0.5 and (now - last_trust_t) > 3.5:
                                backend.write(b"\r")
                                trust_presses += 1
                                last_trust_t = now
                                recent_text = ""
                        else:
                            selected, target = menu
                            if selected != target and trust_navs < 8:
                                if (now - last_nav_t) > 0.8:
                                    backend.write(b"\x1b[B" if target > selected else b"\x1b[A")
                                    trust_navs += 1
                                    last_nav_t = now
                            elif (now - last_trust_t) > 3.5:
                                backend.write(b"\r")
                                trust_presses += 1
                                last_trust_t = now
                                recent_text = ""
                    except OSError:
                        pass

            # Submit pasted prompt once the TUI has rendered and settled
            if prompt_paste is not None and not prompt_submitted and first_render_t is not None:
                if not paste_sent and (now - first_render_t) >= prompt_delay_s:
                    payload = prompt_paste.replace("\r\n", "\n")
                    data = (f"\x1b[200~{payload}\x1b[201~" if bracketed_paste else payload).encode("utf-8")
                    backend.write(data)
                    paste_sent = True
                    paste_sent_at = now
                elif paste_sent and paste_sent_at is not None and (now - paste_sent_at) >= 0.35:
                    backend.write(b"\r")
                    prompt_submitted = True
                    prompt_submitted_at = now
                    last_meaningful_change_t = now

            if backend.poll_exit() is not None:
                # Drain brief trailing bytes before breaking
                for _ in range(5):
                    tail = backend.read_chunk(0.05)
                    if not tail:
                        break
                    pty_bytes += len(tail)
                    raw_chunks.append(tail)
                if completion_reason is None:
                    completion_reason = "process_exit"
                break

            proxy_state = read_proxy_state(proxy_state_file)
            if proxy_state is not None:
                proxy_in_flight, proxy_excluded_s = proxy_state
            if proxy_in_flight > 0:
                # Pausa a contagem de inatividade enquanto há requisição de API em voo
                last_meaningful_change_t = now

            if proxy_in_flight == 0 and (now - t0 - proxy_excluded_s) >= timeout_s:
                timed_out = True
                completion_reason = "timeout"
                break

            # Completion check 1: done_file
            if done_file and os.path.exists(done_file):
                if done_file_since is None:
                    done_file_since = now
                elif (now - done_file_since) >= 1.0:
                    completion_reason = "done_file"
                    turn_wall_s = round(now - t0, 3)
                    break

            # Completion check 2: session watcher (e.g. Clust)
            if prompt_submitted and session_watch and check_clust_session_complete(session_watch):
                if session_complete_since is None:
                    session_complete_since = now
                elif (now - session_complete_since) >= 3.0:
                    completion_reason = "session_complete"
                    turn_wall_s = round(now - t0, 3)
                    break
            else:
                session_complete_since = None

            # Completion check 3: quiescence fallback
            if prompt_submitted and prompt_submitted_at is not None and first_render_t is not None:
                since_submit = now - prompt_submitted_at
                unchanged_for = now - last_meaningful_change_t
                if since_submit >= min_runtime_s and unchanged_for >= idle_seconds:
                    has_files = False
                    try:
                        has_files = any(Path(workspace_dir).iterdir())
                    except OSError:
                        has_files = False
                    if has_files or unchanged_for >= (idle_seconds * 1.5):
                        completion_reason = "idle"
                        turn_wall_s = round(last_meaningful_change_t - t0, 3)
                        break

        # If we stopped due to completion (not natural process exit), exit TUI gracefully
        if completion_reason in ("done_file", "session_complete", "idle") and backend.poll_exit() is None:
            for seq in exit_sequences:
                if backend.poll_exit() is not None:
                    break
                try:
                    backend.write(seq.encode("utf-8"))
                except OSError:
                    break
                deadline = time.monotonic() + 1.5
                while time.monotonic() < deadline:
                    if backend.poll_exit() is not None:
                        break
                    tail = backend.read_chunk(0.1)
                    if tail:
                        pty_bytes += len(tail)
                        raw_chunks.append(tail)
            if backend.poll_exit() is None:
                backend.terminate()
        elif timed_out and backend.poll_exit() is None:
            backend.terminate()

        # Drain any remaining bytes cleanly
        drain_deadline = time.monotonic() + 0.3
        while time.monotonic() < drain_deadline:
            tail = backend.read_chunk(0.05)
            if not tail:
                break
            pty_bytes += len(tail)
            raw_chunks.append(tail)

        raw_exit = backend.poll_exit()
    finally:
        backend.close()
        if live:
            live.close()

    total_wall_s = round(time.monotonic() - t0, 3)
    wall_s = turn_wall_s if turn_wall_s is not None else total_wall_s
    full_bytes = b"".join(raw_chunks)
    if transcript_file:
        Path(transcript_file).parent.mkdir(parents=True, exist_ok=True)
        Path(transcript_file).write_bytes(full_bytes)

    clean_tail = strip_ansi(full_bytes[-16000:].decode("utf-8", errors="replace")).strip()
    graceful_completion = completion_reason in ("done_file", "session_complete", "idle") and not timed_out
    exit_code = 0 if (graceful_completion or raw_exit == 0) else (raw_exit if raw_exit is not None else -1)
    completed = bool(not timed_out and exit_code == 0)

    return {
        "exit_code": exit_code,
        "timed_out": timed_out,
        "completed": completed,
        "completion_reason": completion_reason or "unknown",
        "wall_s": wall_s,
        "total_wall_s": total_wall_s,
        "first_render_ms": first_render_ms if first_render_ms is not None else 0.0,
        "pty_bytes": pty_bytes,
        "transcript_tail": clean_tail[-4000:],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run an interactive TUI command inside a real PTY.")
    parser.add_argument("--spec", required=True, help="Path to JSON run spec")
    parser.add_argument("--result", required=True, help="Path to JSON result output")
    args = parser.parse_args()

    spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))
    result = run_tui_session(spec)
    Path(args.result).write_text(json.dumps(result, indent=2), encoding="utf-8")
    sys.stdout.write(json.dumps(result) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
