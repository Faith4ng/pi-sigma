#!/usr/bin/env python3
"""Real installed Herdr/Pi input-to-frame benchmark with loopback model fixtures.

Uses only a private server, config, claims and precisely created workspaces.
The model is synthetic; Pi, pi-sigma, child dispatch, TUI and input paths are real.
Measures Linux PTY responsiveness. Windows Terminal rendering and IME are outside this probe.
"""
import argparse
import ctypes
import fcntl
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import pty
import re
import shlex
import signal
import socket
import struct
import subprocess
import tempfile
import termios
import threading
import time

REPO = Path(__file__).resolve().parent.parent


def until(check, message, seconds=15):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(.003)
    raise AssertionError(message)


def records(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().split("\n")[:-1] if line]


def stats(values):
    ordered = sorted(values)
    assert ordered and all(math.isfinite(value) and value >= 0 for value in ordered), "missing/invalid timing samples"
    return dict(samples=len(ordered), p50_ms=round(ordered[len(ordered) // 2], 2),
                p95_ms=round(ordered[math.ceil(len(ordered) * .95) - 1], 2),
                max_ms=round(ordered[-1], 2))


def observed_frame(screen, stamp, expected, started):
    """A matching old frame is not evidence of response to a new key."""
    return stamp if expected in screen and stamp >= started else None


def sha(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


class Terminal:
    def __init__(self, library, cols=160, rows=40):
        self.library = library
        self.handle = library.observer_new(cols, rows)
        assert self.handle, "terminal observer allocation failed"
        self.lock = threading.Lock()
        self.buffer = ctypes.create_string_buffer(262144)
        self.screen = ""
        self.updated_ns = 0
        self.raw = bytearray()
        self.error = None

    def feed(self, chunk):
        with self.lock:
            self.raw.extend(chunk)
            self.library.observer_feed(self.handle, chunk, len(chunk))
            size = ctypes.c_size_t()
            result = self.library.observer_text(self.handle, self.buffer, len(self.buffer), ctypes.byref(size))
            if result != 0:
                raise RuntimeError(f"terminal formatting failed: {result}, size={size.value}")
            self.screen = self.buffer.raw[:size.value].decode("utf8", errors="replace")
            self.updated_ns = time.perf_counter_ns()

    def read(self):
        with self.lock:
            if self.error:
                raise self.error
            return self.screen, self.updated_ns

    def close(self):
        self.library.observer_free(self.handle)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--herdr", type=Path, default=Path.home() / ".local/bin/herdr")
    parser.add_argument("--server-binary", type=Path)
    parser.add_argument("--herdr-source", type=Path, default=REPO.parent / "herdr")
    parser.add_argument("--open-tui", type=Path, default=REPO.parent / "pi-open-tui/extensions/open-tui/index.ts")
    parser.add_argument("--native-abort", action="store_true")
    args = parser.parse_args()
    evidence_base = Path(tempfile.gettempdir()) / "pi-sigma"
    evidence_base.mkdir(mode=0o700, exist_ok=True)
    assert not evidence_base.is_symlink(), "evidence base must not be a symlink"
    root = Path(tempfile.mkdtemp(prefix="responsiveness-", dir=evidence_base))
    print(f"EVIDENCE {root}", flush=True)
    archive = next((args.herdr_source / "target/release/build").glob("ghostty-vt-*/out/zig-out/lib/libghostty-vt.a"))
    observer_path = root / "observer.so"
    subprocess.run(["cc", "-O2", "-fPIC", "-shared", "-Wl,--no-undefined", "-I",
                    str(args.herdr_source / "vendor/libghostty-vt/include"),
                    str(REPO / "scripts/fixtures/terminal-observer.c"), str(archive),
                    "-lm", "-lpthread", "-ldl", "-o", str(observer_path)], check=True)
    library = ctypes.CDLL(str(observer_path))
    library.observer_new.argtypes = [ctypes.c_ushort, ctypes.c_ushort]
    library.observer_new.restype = ctypes.c_void_p
    library.observer_feed.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t]
    library.observer_feed.restype = None
    library.observer_text.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
    library.observer_free.argtypes = [ctypes.c_void_p]
    library.observer_free.restype = None
    reconstruction = Terminal(library, 80, 24)
    reconstruction.feed(b"REMOTE_SURVIVED\x1b[1;8HSTILL_SELECTED")
    assert "REMOTE_STILL_SELECTED" in reconstruction.read()[0], "observer did not reconstruct partial redraws"
    reconstruction.close()
    config = root / "config/herdr"
    config.mkdir(parents=True)
    (config / "config.toml").write_text('onboarding = false\n[update]\nversion_check = false\nmanifest_check = false\n')
    api = root / "api.sock"
    env = {key: os.environ[key] for key in ("HOME", "PATH", "LANG") if key in os.environ}
    env.update(TERM="xterm-256color", SHELL="/bin/sh", XDG_CONFIG_HOME=str(root / "config"),
               XDG_STATE_HOME=str(root / "state"), XDG_RUNTIME_DIR=str(root),
               HERDR_SOCKET_PATH=str(api), HERDR_BIN_PATH=str(args.herdr), HERDR_DISABLE_SOUND="1")
    (root / "tmp").mkdir()
    env["TMPDIR"] = str(root / "tmp")
    processes, masters, workers, terminals = [], [], [], []
    workspaces = []

    def spawn(command, observe=False):
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 160, 0, 0))
        try:
            process = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave,
                                       env=env, start_new_session=True)
        finally:
            os.close(slave)
        processes.append(process)
        masters.append(master)
        terminal = Terminal(library) if observe else None
        if terminal:
            terminals.append(terminal)

        def drain():
            try:
                while chunk := os.read(master, 65536):
                    if terminal:
                        terminal.feed(chunk)
            except OSError:
                pass
            except Exception as error:
                if terminal:
                    terminal.error = error

        worker = threading.Thread(target=drain, daemon=True)
        worker.start()
        workers.append(worker)
        return process, master, terminal

    def rpc(method, **params):
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(5)
            connection.connect(str(api))
            connection.sendall((json.dumps(dict(id="responsiveness", method=method, params=params)) + "\n").encode())
            with connection.makefile("rb") as response:
                value = json.loads(response.readline())
        assert "error" not in value, value
        return value["result"]

    requests = []
    provider_errors = []
    stop_streams = threading.Event()
    provider_name = "sigma-responsive-fixture"
    model = f"{provider_name}/fixture"

    class Provider(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"

        def log_message(self, *_args):
            pass

        def do_POST(self):
            try:
                assert self.path == "/v1/chat/completions", self.path
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                assert body["model"] == "fixture"
                user = "\n".join(json.dumps(message.get("content")) for message in body["messages"] if message["role"] == "user")
                child = "SIGMA_RESP_CHILD" in user
                continuation = any(message["role"] == "tool" for message in body["messages"])
                assert child or "SIGMA_RESP_PARENT" in user
                kind = "child" if child else "parent-stream" if continuation else "parent-tools"
                receipt = dict(kind=kind, bytes=0, closed=False,
                               roles=[message["role"] for message in body["messages"]],
                               tool_names=[tool["function"]["name"] for tool in body.get("tools", [])],
                               last_text=str(body["messages"][-1].get("content"))[:800])
                requests.append(receipt)
                print(f"REQUEST {len(requests)} {kind}", flush=True)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()

                def send(delta, finish=None):
                    packet = json.dumps(dict(id="responsive-fixture", object="chat.completion.chunk", created=1,
                                             model="fixture", choices=[dict(index=0, delta=delta, finish_reason=finish)]))
                    self.wfile.write(f"data: {packet}\n\n".encode())
                    self.wfile.flush()

                send(dict(role="assistant"))
                if kind == "parent-tools":
                    assert any(tool["function"]["name"] == "subagent" for tool in body.get("tools", []))
                    for index in range(3):
                        arguments = dict(role="explorer", task=f"SIGMA_RESP_CHILD {index}: stream this local acceptance fixture, use no tools.",
                                         workspaceRoot=str(root), timeoutSeconds=120, model=model)
                        send(dict(tool_calls=[dict(index=index, id=f"responsive-{index}", type="function",
                                                   function=dict(name="subagent", arguments=json.dumps(arguments)))]))
                    send({}, "tool_calls")
                    self.wfile.write(b"data: [DONE]\n\n")
                    return
                seed = "".join(f"LOAD{index:06d} 中文🙂 local streaming acceptance line with ordinary text.\n" for index in range(1024))
                receipt["bytes"] += len(seed.encode())
                send(dict(content=seed))
                index = 1024
                deadline = time.monotonic() + 90
                while not stop_streams.is_set() and time.monotonic() < deadline:
                    text = f"LOAD{index:06d} 中文🙂 continuing local fixture output.\n"
                    receipt["bytes"] += len(text.encode())
                    send(dict(content=text))
                    index += 1
                    time.sleep(.05)
                send({}, "stop")
                self.wfile.write(b"data: [DONE]\n\n")
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as error:
                provider_errors.append(repr(error))
            finally:
                if "receipt" in locals():
                    receipt["closed"] = True

    provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    provider.daemon_threads = True
    provider_thread = threading.Thread(target=provider.serve_forever, daemon=True)
    provider_thread.start()
    agent = root / "agent"
    agent.mkdir()
    (agent / "auth.json").write_text("{}")
    (agent / "settings.json").write_text(json.dumps(dict(defaultProvider=provider_name, defaultModel="fixture", packages=[], retry=dict(enabled=False))))
    (agent / "models.json").write_text(json.dumps(dict(providers={provider_name: dict(api="openai-completions",
        baseUrl=f"http://127.0.0.1:{provider.server_port}/v1", apiKey="fixture-not-a-secret",
        models=[dict(id="fixture", reasoning=False, contextWindow=1048576, maxTokens=131072,
                     cost=dict(input=0, output=0, cacheRead=0, cacheWrite=0))])})))
    wrapper = root / "pi-fixture"
    claims = root / "claims"
    wrapper.write_text("#!/bin/sh\nexport PI_CODING_AGENT_DIR=" + shlex.quote(str(agent)) +
                       "\nexport TMPDIR=" + shlex.quote(str(root / "tmp")) +
                       "\nexport PI_SIGMA_TMP_ROOT=" + shlex.quote(str(claims)) +
                       "\nexport PI_SIGMA_PI_BIN=" + shlex.quote(str(wrapper)) +
                       "\nexec " + shlex.quote(str(Path.home() / ".local/bin/pi")) + ' "$@"\n')
    wrapper.chmod(0o700)
    results = []
    old_handlers = {number: signal.getsignal(number) for number in (signal.SIGINT, signal.SIGTERM)}

    def interrupted(number, _frame):
        # This controller owns private servers, unlike the production extension.
        # A timeout/interrupt must unwind its finally block, not orphan them.
        raise InterruptedError(f"private responsiveness probe interrupted by signal {number}")

    for number in old_handlers:
        signal.signal(number, interrupted)

    try:
        server, _, _ = spawn([str(args.server_binary or args.herdr), "server"])
        until(lambda: api.exists() and (root / "api-client.sock").exists(), "private server did not start")
        client, master, terminal = spawn([str(args.herdr), "client"], observe=True)
        until(lambda: b"\x1b[?u" in terminal.raw, "host keyboard query missing")
        os.write(master, b"\x1b[?1u\x1b[?1016;0$y\x1b[?1;2c")

        def visible(text):
            screen, stamp = terminal.read()
            return stamp if text in screen else None

        for label, extra in [("sigma-native", []), ("sigma-open-tui", ["-e", str(args.open_tui)])]:
            assert args.open_tui.exists() or not extra, "requested open-tui extension is missing"
            before_requests = len(requests)
            stop_streams.clear()
            log = root / f"{label}.jsonl"
            created = rpc("workspace.create", cwd=str(root), focus=True, label=label)
            workspace = created["workspace"]["workspace_id"]
            pane = created["root_pane"]["pane_id"]
            workspaces.append(workspace)
            command = [str(wrapper), "--offline", "--no-extensions", "--no-context-files", "--no-skills",
                       "--no-prompt-templates", "--no-mcp", "--tui-mode", "fullscreen", "--name", label,
                       "--model", model, "--session-dir", str(root / "sessions"),
                       "--tools", "subagent,subagent_status", "-e", str(REPO / "runtime/main.ts"),
                       "-e", str(REPO / "scripts/fixtures/acceptance-input.ts"), *extra]
            rpc("pane.send_input", pane_id=pane, text="SIGMA_INPUT_LOG=" + shlex.quote(str(log)) + " " + shlex.join(command), keys=["Enter"])
            until(lambda: any(entry.get("phase") == "ready" for entry in records(log)), f"{label}: real Pi did not start", 30)
            time.sleep(.5)
            print(f"PHASE {label} idle", flush=True)

            def keys(phase, count):
                os.write(master, b"\x15")
                time.sleep(.1)
                # A lone 'a' also occurs in startup chrome. Establish a unique
                # editor prefix before timing, and require a post-input frame.
                os.write(master, b"zqjxprobe")
                until(lambda: visible("zqjxprobe"), "editor prefix not visible")
                samples, received = [], []
                expected = "zqjxprobe"
                for index in range(count):
                    letter = "abcdefghijklmnopqrstuvwx"[index % 24]
                    expected += letter
                    started = time.perf_counter_ns()
                    os.write(master, letter.encode())
                    def echoed():
                        screen, stamp = terminal.read()
                        return observed_frame(screen, stamp, expected, started)

                    stamp = until(echoed, f"{label}/{phase}: key not rendered: {expected!r}", 5)
                    samples.append((stamp - started) / 1e6)
                    events = [entry for entry in records(log) if entry.get("phase") == "input" and entry.get("data") == letter and int(entry["ns"]) >= started]
                    assert events, f"{label}/{phase}: no real Pi input receipt"
                    received.append((int(events[0]["ns"]) - started) / 1e6)
                    time.sleep(.065)
                result = dict(phase=phase, input_to_frame=stats(samples), input_to_pi=stats(received))
                assert min(samples) >= 0 and min(received) >= 0, "clock/observation mismatch"
                print(json.dumps(dict(scenario=label, **result)), flush=True)
                return result

            phases = [keys("idle", 20)]
            os.write(master, b"\x15")
            time.sleep(.1)
            os.write(master, b"\x1b[200~SIGMA_RESP_PARENT: launch three local fixture children.\x1b[201~\r")
            until(lambda: len([req for req in requests[before_requests:] if req["kind"] == "child"]) == 3 and
                  any(req["kind"] == "parent-stream" for req in requests[before_requests:]), "three real child streams did not start", 45)
            until(lambda: "LOAD001" in terminal.read()[0], "parent streaming output not visible", 15)
            time.sleep(2)
            print(f"PHASE {label} streaming parent + 3 real children", flush=True)
            phases.append(keys("streaming+3children", 30))

            def first_line():
                values = re.findall(r"LOAD(\d{6})", terminal.read()[0])
                return min(map(int, values)) if values else None

            wheel_frames, wheel_received = [], []
            # The first notch can detach follow-bottom at the same time as a
            # newly streamed line advances it: equal top rows then mean a
            # response, not a frozen wheel. Start timings after detachment.
            os.write(master, b"\x1b[<64;90;12M")
            until(lambda: "Jump to latest" in terminal.read()[0], "wheel did not detach transcript follow-bottom", 5)
            time.sleep(.15)
            for _ in range(12):
                before = until(first_line, "no numbered output available before scrolling")
                started = time.perf_counter_ns()
                os.write(master, b"\x1b[<64;90;12M")

                def scrolled_up():
                    top = first_line()
                    stamp = terminal.read()[1]
                    return stamp if top is not None and top < before and stamp >= started else None

                try:
                    stamp = until(scrolled_up, f"wheel did not move visible transcript above LOAD{before:06d}", 5)
                except AssertionError:
                    (root / f"{label}-wheel-screen.txt").write_text(terminal.read()[0])
                    (root / f"{label}-wheel-pane.json").write_text(json.dumps(rpc("pane.get", pane_id=pane), indent=2))
                    raise
                wheel_frames.append((stamp - started) / 1e6)
                events = [entry for entry in records(log) if entry.get("phase") == "input" and "\x1b[<" in entry.get("data", "") and int(entry["ns"]) >= started]
                if events:
                    wheel_received.append((int(events[0]["ns"]) - started) / 1e6)
                time.sleep(.08)
            wheels = dict(input_to_scroll_frame=stats(wheel_frames), input_to_pi=stats(wheel_received) if wheel_received else None)
            print(json.dumps(dict(scenario=label, wheel=wheels)), flush=True)
            # A real encoded Escape traverses the same host input path as the keys.
            assert sorted(req["kind"] for req in requests[before_requests:]) == ["child"] * 3 + ["parent-stream", "parent-tools"], "unexpected requests before abort"
            requests_before_abort = len(requests)
            os.write(master, b"\x1b[27u")
            until(lambda: any(entry.get("phase") == "settled" and entry.get("aborted") for entry in records(log)), "native parent abort was not observed", 10)
            time.sleep(2.5)
            assert len(requests) == requests_before_abort, "abort restarted a parent or child model request"
            assert not provider_errors, provider_errors
            case_requests = list(requests[before_requests:])
            results.append(dict(scenario=label, phases=phases, wheel=wheels, requests=case_requests))
            stop_streams.set()
            rpc("workspace.close", workspace_id=workspace)
            workspaces.remove(workspace)
            until(lambda: all(req["closed"] for req in case_requests), "fixture provider streams did not close", 5)

        if args.native_abort:
            print("PHASE production native abort/reload/child-close acceptance", flush=True)
            subprocess.run(["node", str(REPO / "scripts/probe-native-abort.ts")], env=env, cwd=REPO, timeout=120, check=True)
        assert server.poll() is None and client.poll() is None, "private Herdr died during the probe"
        result = dict(root=str(root), binary=str(args.herdr), sha256=sha(args.herdr),
                      server_binary=str(args.server_binary or args.herdr), results=results,
                      native_abort=args.native_abort, limitations="PTY/VT response; not Windows Terminal GPU/IME")
        (root / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
        print(f"PASS responsiveness; evidence={root / 'result.json'}", flush=True)
    except BaseException as error:
        (root / "failure.json").write_text(json.dumps(dict(error=repr(error), requests=requests,
                                                         provider_errors=provider_errors), indent=2))
        if terminals:
            (root / "failure-screen.txt").write_text(terminals[-1].read()[0])
        raise
    finally:
        cleanup_errors = []
        stop_streams.set()
        for workspace in workspaces:
            try:
                rpc("workspace.close", workspace_id=workspace)
            except (OSError, AssertionError) as error:
                cleanup_errors.append(f"private workspace cleanup failed: {error}")
        for process in reversed(processes):
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
        for master in masters:
            os.close(master)
        for worker in workers:
            worker.join(timeout=2)
        if any(worker.is_alive() for worker in workers):
            cleanup_errors.append("a private PTY drain worker did not exit")
        else:
            for terminal in terminals:
                terminal.close()
        provider.shutdown()
        provider.server_close()
        provider_thread.join(timeout=2)
        for number, handler in old_handlers.items():
            signal.signal(number, handler)
        if cleanup_errors:
            raise RuntimeError("; ".join(cleanup_errors))


if __name__ == "__main__":
    main()
