"""Isolated child-process runner for untrusted GLB parsing and WebGL rendering (step 6.2).

Why an isolated child process:
- Any OOM, runaway WASM decoder (Draco/Meshopt), or Chromium hang/crash on an
  untrusted GLB stays inside a single task child process that is killed by hard
  timeout (`PROCESSING_TASK_TIMEOUT_SECONDS`) or memory cap (`RLIMIT_AS` for
  Python parsing; Chromium js-flags + container cgroup mem limit for rendering)
  without taking down the worker process.
- The local HTTP asset server binds ONLY to 127.0.0.1 and serves ONLY the
  static render.html, bundled three.js/draco assets, and the single GLB file in
  workdir; Chromium runs with `--host-resolver-rules=MAP * ~NOTFOUND,
  EXCLUDE 127.0.0.1` so any external URI in a malicious glTF is both blocked by
  our GLB validator, blocked by Three.js LoadingManager, AND unresolvable at DNS
  level.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import websockets

from .glb import GlbLimits, GlbValidationError, parse_and_validate_glb

ASSETS_DIR = Path(__file__).resolve().parent / "assets"
RENDER_HTML = ASSETS_DIR / "render.html"
# Configured asset root (container: /app/three-assets, generated at build time
# from frontend/package-lock.json); the service-local directory is the fallback
# for local runs (`make test-processing` syncs it first).
CONFIGURED_ASSETS_DIR = os.environ.get("THREE_ASSETS_DIR", "").strip()
THREE_DIR = (
    Path(CONFIGURED_ASSETS_DIR)
    if CONFIGURED_ASSETS_DIR
    else ASSETS_DIR / "three"
)
DRACO_DIR = THREE_DIR / "examples" / "jsm" / "libs" / "draco" / "gltf"


def three_version() -> str:
    """three.js version of the bundled assets (empty when unknown)."""
    version_file = THREE_DIR / "VERSION"
    package_file = THREE_DIR / "package.json"
    if version_file.is_file():
        return version_file.read_text(encoding="utf-8").strip()
    if package_file.is_file():
        import json as _json

        return str(_json.loads(package_file.read_text(encoding="utf-8")).get("version", ""))
    return ""


def assets_ready() -> bool:
    """True when the renderer assets are present (used by /health/ready)."""
    return (THREE_DIR / "build" / "three.module.js").is_file() and RENDER_HTML.is_file()

_CHROMIUM_CACHE_PATTERNS = (
    "chromium-*/chrome-linux*/chrome",
    "chromium_headless_shell-*/chrome-linux*/chrome-headless-shell",
)


def find_chromium_binary(configured: str = "") -> str:
    """Locate Chromium executable (env override -> system PATH -> Playwright cache)."""
    if configured:
        return configured
    for candidate in (
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        shutil.which("google-chrome"),
    ):
        if candidate:
            return candidate
    cache_root = Path.home() / ".cache" / "ms-playwright"
    if cache_root.is_dir():
        for pattern in _CHROMIUM_CACHE_PATTERNS:
            matches = sorted(cache_root.glob(pattern))
            if matches:
                return str(matches[-1])
    raise FileNotFoundError("Chromium executable not found (set CHROMIUM_EXECUTABLE_PATH)")


class _LocalRenderHandler(BaseHTTPRequestHandler):
    """Serves strictly local render.html, three.js assets, and one GLB file."""

    glb_path: Path

    def log_message(self, format: str, *args: object) -> None:
        return

    def do_GET(self) -> None:
        if self.path == "/index.html":
            self._send(200, "text/html; charset=utf-8", RENDER_HTML.read_bytes())
            return
        if self.path == "/model.glb":
            self._send(200, "model/gltf-binary", self.glb_path.read_bytes())
            return
        if self.path.startswith("/three/"):
            rel = self.path[len("/three/") :]
            fp = (THREE_DIR / rel).resolve()
            if not fp.is_relative_to(THREE_DIR.resolve()) or not fp.is_file():
                self.send_error(404)
                return
            ct = (
                "application/javascript; charset=utf-8"
                if fp.suffix == ".js"
                else "application/octet-stream"
            )
            self._send(200, ct, fp.read_bytes())
            return
        if self.path.startswith("/draco/"):
            rel = self.path[len("/draco/") :]
            fp = (DRACO_DIR / rel).resolve()
            if not fp.is_relative_to(DRACO_DIR.resolve()) or not fp.is_file():
                self.send_error(404)
                return
            ct = (
                "application/javascript; charset=utf-8"
                if fp.suffix == ".js"
                else "application/wasm"
            )
            self._send(200, ct, fp.read_bytes())
            return
        self.send_error(404)

    def _send(self, code: int, content_type: str, body: bytes) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


async def _cdp_render(
    glb_path: Path,
    chromium_path: str,
    timeout_seconds: float,
    chromium_no_sandbox: bool,
) -> dict[str, Any]:
    """Run headless Chromium + SwiftShader WebGL via CDP and return WebP + stats."""
    handler_cls = type(
        "_BoundLocalRenderHandler",
        (_LocalRenderHandler,),
        {"glb_path": glb_path},
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    port = server.server_address[1]
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    # Profile directory always goes into /tmp (writable tmpfs even if glb_path sits
    # in a read-only mount during tests).
    profile_dir = tempfile.mkdtemp(prefix="3dpaint-chr-")
    stderr_r, stderr_w = os.pipe()
    args = [
        chromium_path,
        "--headless=new",
        "--disable-gpu-sandbox",
        "--disable-dev-shm-usage",
        "--remote-debugging-port=0",
        f"--user-data-dir={profile_dir}",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-webgl",
        "--ignore-gpu-blocklist",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-extensions",
        "--mute-audio",
        "--js-flags=--max-old-space-size=512",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "about:blank",
    ]
    if chromium_no_sandbox:
        args.insert(2, "--no-sandbox")

    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=stderr_w,
        start_new_session=True,
    )
    os.close(stderr_w)

    async def kill_browser() -> None:
        # Always kill the whole process group, even when the leader has already
        # exited: Chromium's renderer/crashpad children outlive it, and the old
        # `if proc.returncode is None` guard skipped the group kill exactly in
        # that case. The leak was measurable (TD-55): after ~90 renders the
        # container held 720 `chromium` + 180 `chrome_crashpad` processes, hit
        # `pids.max` and every further render failed with `render_failed` or
        # `timeout` ("Cannot fork"). SIGKILL to the group is idempotent.
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        with contextlib.suppress(ProcessLookupError, TimeoutError):
            await asyncio.wait_for(proc.wait(), timeout=5.0)

    try:
        ws_url: str | None = None
        buf = b""
        # Startup budget scales with the task timeout: under a loaded host the
        # browser process can take tens of seconds to expose DevTools, and a
        # tight fixed deadline would fail healthy runs (observed in e2e).
        startup_budget = max(20.0, timeout_seconds * 0.5)
        deadline = time.monotonic() + startup_budget
        os.set_blocking(stderr_r, False)
        while time.monotonic() < deadline:
            if proc.returncode is not None:
                raise GlbValidationError(
                    "render_failed",
                    f"Рендерер завершился с ошибкой на старте (код {proc.returncode}).",
                )
            with contextlib.suppress(BlockingIOError):
                chunk = os.read(stderr_r, 4096)
                if chunk:
                    buf += chunk
                    match = re.search(rb"DevTools listening on (ws://\S+)", buf)
                    if match:
                        ws_url = match.group(1).decode("utf-8")
                        break
            await asyncio.sleep(0.05)

        if ws_url is None:
            raise GlbValidationError("timeout", "Рендерер не успел запуститься вовремя.")

        async with websockets.connect(ws_url, max_size=50 * 1024 * 1024) as ws:
            msg_id = 0

            async def cdp(
                method: str,
                params: dict[str, Any] | None = None,
                session_id: str | None = None,
            ) -> dict[str, Any]:
                nonlocal msg_id
                msg_id += 1
                cid = msg_id
                payload: dict[str, Any] = {"id": cid, "method": method, "params": params or {}}
                if session_id is not None:
                    payload["sessionId"] = session_id
                await ws.send(json.dumps(payload))
                while True:
                    raw = json.loads(await ws.recv())
                    if raw.get("id") == cid:
                        if "error" in raw:
                            raise RuntimeError(str(raw["error"]))
                        return raw["result"]

            targets = (await cdp("Target.getTargets"))["targetInfos"]
            page_tid = next(t["targetId"] for t in targets if t["type"] == "page")
            attached = await cdp(
                "Target.attachToTarget", {"targetId": page_tid, "flatten": True}
            )
            sid = attached["sessionId"]
            await cdp("Page.enable", session_id=sid)
            await cdp(
                "Page.navigate",
                {"url": f"http://127.0.0.1:{port}/index.html"},
                session_id=sid,
            )

            # The page imports three.js (~2 MB) from the local asset server;
            # under a loaded host that can take far longer than a fixed 7.5 s
            # (observed as `render_failed` in the e2e suite), so the wait uses
            # the same load-resilient budget as the browser startup.
            init_deadline = time.monotonic() + startup_budget
            while time.monotonic() < init_deadline:
                r = await cdp(
                    "Runtime.evaluate",
                    {"expression": "Boolean(window.__RENDER_READY)"},
                    session_id=sid,
                )
                if r["result"].get("value") is True:
                    break
                await asyncio.sleep(0.05)
            else:
                raise GlbValidationError("render_failed", "Страница рендера не инициализировалась.")

            eval_timeout_ms = max(1000, int(timeout_seconds * 1000))
            res = await cdp(
                "Runtime.evaluate",
                {
                    "expression": f"window.renderGlbFromUrl('/model.glb', {eval_timeout_ms})",
                    "awaitPromise": True,
                    "returnByValue": True,
                },
                session_id=sid,
            )
            value = res.get("result", {}).get("value")
            if not isinstance(value, dict):
                raise GlbValidationError("render_failed", "Рендерер вернул пустой результат.")
            return value
    finally:
        with contextlib.suppress(OSError):
            os.close(stderr_r)
        await kill_browser()
        server.shutdown()
        server.server_close()
        shutil.rmtree(profile_dir, ignore_errors=True)


def _child_main(argv: list[str]) -> int:
    """Entry point inside the isolated child process: python -m processing.sandbox <req.json>."""
    req_path = Path(argv[1])
    req = json.loads(req_path.read_text(encoding="utf-8"))
    glb_path = Path(req["glb_path"])
    preview_out = Path(req["preview_out"])
    limits = GlbLimits(**req["limits"])
    timeout_seconds = float(req["timeout_seconds"])
    chromium_path = str(req["chromium_path"])
    chromium_no_sandbox = bool(req["chromium_no_sandbox"])

    try:
        stats = parse_and_validate_glb(glb_path, limits)
        render_res = asyncio.run(
            asyncio.wait_for(
                _cdp_render(glb_path, chromium_path, timeout_seconds, chromium_no_sandbox),
                timeout=timeout_seconds,
            )
        )
        if not render_res.get("ok"):
            code = str(render_res.get("code") or "render_failed")
            error = str(render_res.get("error") or "Ошибка рендера превью.")
            req_path.with_suffix(".out.json").write_text(
                json.dumps({"ok": False, "code": code, "reason": error}),
                encoding="utf-8",
            )
            return 0

        webp_bytes = base64.b64decode(render_res["webpBase64"])
        preview_out.write_bytes(webp_bytes)

        v_count = int(render_res.get("vertexCount") or stats.vertex_count)
        f_count = int(render_res.get("faceCount") or stats.face_count)
        if v_count > limits.max_vertices or f_count > limits.max_triangles:
            req_path.with_suffix(".out.json").write_text(
                json.dumps(
                    {
                        "ok": False,
                        "code": "limits_exceeded",
                        "reason": (
                            f"Декодированная модель превышает лимиты "
                            f"(вершин {v_count}/{limits.max_vertices}, "
                            f"полигонов {f_count}/{limits.max_triangles})."
                        ),
                    }
                ),
                encoding="utf-8",
            )
            return 0

        out_payload = {
            "ok": True,
            "vertex_count": v_count,
            "face_count": f_count,
            "bounding_box": render_res.get("boundingBox") or stats.bounding_box,
            "has_uv": bool(render_res.get("hasUv") or stats.has_uv),
            "mesh_count": stats.mesh_count,
            "material_count": stats.material_count,
            "texture_count": stats.texture_count,
        }
        req_path.with_suffix(".out.json").write_text(json.dumps(out_payload), encoding="utf-8")
        return 0
    except GlbValidationError as exc:
        req_path.with_suffix(".out.json").write_text(
            json.dumps({"ok": False, "code": exc.code, "reason": exc.reason}),
            encoding="utf-8",
        )
        return 0
    except TimeoutError:
        req_path.with_suffix(".out.json").write_text(
            json.dumps(
                {"ok": False, "code": "timeout", "reason": "Обработка превысила лимит времени."}
            ),
            encoding="utf-8",
        )
        return 0
    except Exception as exc:
        req_path.with_suffix(".out.json").write_text(
            json.dumps({"ok": False, "code": "internal", "reason": f"Внутренняя ошибка: {exc}"}),
            encoding="utf-8",
        )
        return 0


@dataclass(frozen=True, slots=True)
class SandboxResult:
    glb_path: Path
    preview_webp_path: Path
    vertex_count: int
    face_count: int
    bounding_box: dict[str, list[float]]
    has_uv: bool
    parse_ms: float
    render_ms: float


_PARSE_CHILD_CODE = """
import json, resource, sys
from pathlib import Path
from processing.glb import GlbLimits, GlbValidationError, parse_and_validate_glb
req = json.loads(Path(sys.argv[1]).read_text())
mem = int(req.get("memory_limit_mb", 0))
if mem > 0:
    b = mem * 1024 * 1024
    # RLIMIT_AS applies to new mmap/brk allocations; lower soft & hard so any
    # further allocation above the current RSS + headroom fails deterministically.
    cur_soft, cur_hard = resource.getrlimit(resource.RLIMIT_AS)
    target = b if cur_hard == resource.RLIM_INFINITY else min(b, cur_hard)
    resource.setrlimit(resource.RLIMIT_AS, (target, target))
try:
    st = parse_and_validate_glb(Path(req["glb_path"]), GlbLimits(**req["limits"]))
    out = {
        "ok": True,
        "vertex_count": st.vertex_count,
        "face_count": st.face_count,
        "bounding_box": st.bounding_box,
        "has_uv": st.has_uv,
    }
    Path(sys.argv[2]).write_text(json.dumps(out))
except GlbValidationError as e:
    Path(sys.argv[2]).write_text(json.dumps({"ok": False, "code": e.code, "reason": e.reason}))
except (MemoryError, OSError):
    Path(sys.argv[2]).write_text(
        json.dumps({"ok": False, "code": "limits_exceeded", "reason": "Превышен лимит памяти GLB."})
    )
"""


#: Process names whose zombies are ours to collect (the Chromium tree).
_BROWSER_COMM_PREFIXES = ("chromium", "chrome")

#: The container runs `python -m processing` as PID 1, and PID 1 must reap
#: every orphan. Chromium's children are reparented to it as soon as the
#: sandbox child exits, so without this they stay zombies and eat the PID
#: budget (`pids_limit`): measured 410 zombies after ~41 renders (TD-55).
_PROC = Path("/proc")


def zombie_browser_pids(ppid: int, proc_root: Path = _PROC) -> list[int]:
    """Zombie Chromium processes whose parent is `ppid` (ours to reap).

    Pure except for reading `/proc`, so the parsing is unit-testable with a
    fake proc directory.
    """
    pids: list[int] = []
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return pids

    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text(encoding="utf-8", errors="replace")
            comm = (entry / "comm").read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            continue

        # /proc/<pid>/stat: "pid (comm) state ppid ...". `comm` may contain
        # spaces and parentheses, so the LAST ')' is the separator.
        close = stat.rfind(")")
        fields = stat[close + 2 :].split()
        if len(fields) < 2:
            continue
        state, parent = fields[0], fields[1]
        if state != "Z" or not parent.isdigit() or int(parent) != ppid:
            continue
        if not comm.startswith(_BROWSER_COMM_PREFIXES):
            continue
        pids.append(int(entry.name))

    # /proc iteration order is arbitrary; a stable order keeps logs and the
    # unit test comparable.
    return sorted(pids)


def reap_orphan_browsers(proc_root: Path = _PROC) -> int:
    """Collects zombie Chromium processes reparented to this process.

    Only zombies are touched and only those whose command name is Chromium —
    asyncio's own subprocess watcher keeps its own children, so there is no
    interference with the sandbox tasks.
    """
    reaped = 0
    for pid in zombie_browser_pids(os.getpid(), proc_root):
        try:
            os.waitpid(pid, os.WNOHANG)
            reaped += 1
        except ChildProcessError:
            # Not our child (yet): the next call will collect it.
            continue
    return reaped


_ATLAS_CHILD_CODE = """
import json, resource, sys, traceback
from pathlib import Path
from processing.uvbake import AtlasError, bake_atlas

req = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
mem = int(req.get("memory_limit_mb", 0))
if mem > 0:
    limit = mem * 1024 * 1024
    cur_soft, cur_hard = resource.getrlimit(resource.RLIMIT_AS)
    target = limit if cur_hard == resource.RLIM_INFINITY else min(limit, cur_hard)
    resource.setrlimit(resource.RLIMIT_AS, (target, target))
try:
    result = bake_atlas(
        Path(req["source"]),
        Path(req["output_dir"]),
        atlas_version=int(req["atlas_version"]),
        max_atlas_size=int(req["max_atlas_size"]),
        max_triangles=int(req["max_triangles"]),
    )
    out = {
        "ok": True,
        "glb_path": str(result.glb_path),
        "triangles": result.triangle_count,
        "charts": result.chart_count,
        "fill": result.fill_ratio,
        "bake_ms": result.bake_ms,
        "total_ms": result.total_ms,
        "targets": [
            {
                "materialIndex": t.material_index,
                "path": str(t.png_path),
                "width": t.width,
                "height": t.height,
            }
            for t in result.targets
        ],
    }
except AtlasError as exc:
    out = {"ok": False, "code": exc.code, "reason": exc.message}
except (MemoryError, OSError):
    out = {"ok": False, "code": "atlas_memory", "reason": "Развёртке не хватило памяти."}
except Exception as exc:
    import traceback
    traceback.print_exc()
    out = {
        "ok": False,
        "code": "atlas_failed",
        "reason": f"Не удалось построить развёртку ({exc.__class__.__name__}).",
    }
Path(sys.argv[2]).write_text(json.dumps(out))
"""


@dataclass(frozen=True, slots=True)
class AtlasTaskResult:
    """Outcome of the sandboxed unwrap+bake child."""

    glb_path: Path
    targets: list[dict[str, object]]
    triangles: int
    charts: int
    fill: float
    bake_ms: float
    total_ms: float


def run_atlas_task(
    source: Path,
    workdir: Path,
    *,
    atlas_version: int,
    max_atlas_size: int,
    max_triangles: int,
    timeout_seconds: float,
    memory_limit_mb: int,
) -> AtlasTaskResult:
    """Unwraps + bakes in a separate process (ADR 0027, the 6.2 sandbox rules).

    The child gets RLIMIT_AS (a hostile model cannot eat the worker's memory) and
    is killed on timeout; it reports a stable ``atlas_*`` code for every failure,
    which the worker turns into an ``AtlasFailed`` event. ``xatlas`` and the
    numpy rasteriser are CPU/RAM heavy, so this is exactly the kind of work the
    sandbox exists for.
    """
    from .worker import ProcessingError

    workdir.mkdir(parents=True, exist_ok=True)
    request_file = workdir / "atlas_req.json"
    output_file = workdir / "atlas_out.json"
    request_file.write_text(
        json.dumps(
            {
                "source": str(source),
                "output_dir": str(workdir),
                "atlas_version": atlas_version,
                "max_atlas_size": max_atlas_size,
                "max_triangles": max_triangles,
                "memory_limit_mb": memory_limit_mb,
            }
        ),
        encoding="utf-8",
    )

    started = time.perf_counter()
    # NOTE: no `start_new_session=True` here. The bake child is a single Python
    # process (no grandchildren), and a new session forces the fork() code path
    # of subprocess. `run_atlas_task` runs in a worker THREAD (asyncio.to_thread)
    # and a fork from a multithreaded process crashed the child with a glibc
    # "pthread_mutex_lock ... robust" assertion. Without a new session Python
    # uses posix_spawn, which is safe from threads; `kill()` is enough.
    process = subprocess.Popen(
        [sys.executable, "-c", _ATLAS_CHILD_CODE, str(request_file), str(output_file)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        _stdout, stderr = process.communicate(timeout=timeout_seconds)
    except subprocess.TimeoutExpired as exc:
        with contextlib.suppress(ProcessLookupError):
            process.kill()
        process.wait(timeout=5)
        raise ProcessingError(
            "atlas_timeout", "Построение временной развёртки превысило лимит времени."
        ) from exc
    if stderr and not output_file.is_file():
        detail = stderr.decode("utf-8", "replace")[:2000]
        print(f"[sandbox] atlas child stderr: {detail}", file=sys.stderr)

    if not output_file.is_file():
        # Killed by the OOM killer / crashed: the address-space cap is the most
        # likely reason (a 195k-triangle model needs ~330 MB).
        code = "atlas_memory" if process.returncode in (-9, -11, 137, 139) else "atlas_failed"
        raise ProcessingError(code, "Процесс развёртки завершился без результата.")

    payload = json.loads(output_file.read_text(encoding="utf-8"))
    if not payload.get("ok"):
        raise ProcessingError(
            str(payload.get("code", "atlas_failed")),
            str(payload.get("reason", "Не удалось построить временную развёртку.")),
        )

    elapsed_ms = (time.perf_counter() - started) * 1000.0
    del elapsed_ms  # the child reports its own timing (measured inside the bake)
    return AtlasTaskResult(
        glb_path=Path(payload["glb_path"]),
        targets=list(payload["targets"]),
        triangles=int(payload["triangles"]),
        charts=int(payload["charts"]),
        fill=float(payload["fill"]),
        bake_ms=float(payload["bake_ms"]),
        total_ms=float(payload["total_ms"]),
    )


def run_sandboxed_task(
    glb_path: Path,
    workdir: Path,
    *,
    limits: GlbLimits,
    timeout_seconds: float,
    chromium_path: str,
    chromium_no_sandbox: bool = True,
    parser_memory_limit_mb: int = 512,
) -> SandboxResult:
    """Execute parsing (strict RLIMIT_AS child) + rendering (timeout-killed child)."""
    from .worker import ProcessingError

    limits_dict = {
        "max_file_bytes": limits.max_file_bytes,
        "max_json_bytes": limits.max_json_bytes,
        "max_vertices": limits.max_vertices,
        "max_triangles": limits.max_triangles,
        "max_meshes": limits.max_meshes,
        "max_materials": limits.max_materials,
        "max_textures": limits.max_textures,
        "max_texture_bytes": limits.max_texture_bytes,
        "max_texture_dimension": limits.max_texture_dimension,
        "max_node_depth": limits.max_node_depth,
        "allow_compressed": limits.allow_compressed,
    }

    t0 = time.perf_counter()
    workdir.mkdir(parents=True, exist_ok=True)
    parse_req = workdir / "parse_req.json"
    parse_out = workdir / "parse_out.json"
    parse_req.write_text(
        json.dumps(
            {
                "glb_path": str(glb_path),
                "limits": limits_dict,
                "memory_limit_mb": parser_memory_limit_mb,
            }
        ),
        encoding="utf-8",
    )
    parse_proc = subprocess.Popen(
        [sys.executable, "-c", _PARSE_CHILD_CODE, str(parse_req), str(parse_out)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        parse_proc.communicate(timeout=max(5.0, min(30.0, timeout_seconds)))
    except subprocess.TimeoutExpired as exc:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(parse_proc.pid, signal.SIGKILL)
        parse_proc.wait(timeout=5)
        raise ProcessingError("timeout", "Разбор модели превысил лимит времени.") from exc

    parse_ms = (time.perf_counter() - t0) * 1000.0
    if not parse_out.is_file():
        code = "limits_exceeded" if parse_proc.returncode in (-9, -11, 137, 139) else "corrupt"
        raise ProcessingError(
            code,
            "Процесс разбора модели завершился аварийно или превысил лимит памяти.",
        )
    parsed = json.loads(parse_out.read_text(encoding="utf-8"))
    if not parsed.get("ok"):
        raise ProcessingError(
            str(parsed.get("code", "corrupt")),
            str(parsed.get("reason", "Некорректный GLB.")),
        )

    t1 = time.perf_counter()
    req_file = workdir / "render_req.json"
    out_file = req_file.with_suffix(".out.json")
    preview_out = workdir / "preview.webp"
    req_file.write_text(
        json.dumps(
            {
                "glb_path": str(glb_path),
                "preview_out": str(preview_out),
                "limits": limits_dict,
                "timeout_seconds": timeout_seconds,
                "chromium_path": chromium_path,
                "chromium_no_sandbox": chromium_no_sandbox,
                "parser_memory_limit_mb": parser_memory_limit_mb,
            }
        ),
        encoding="utf-8",
    )

    # A headless Chromium started on a loaded host can crash during startup
    # (exit -5/-6, observed in the parallel e2e suite). That is an environment
    # hiccup, not a property of the model, so the render child is retried once
    # before the model is failed with `render_failed`.
    attempts = 2
    for attempt in range(1, attempts + 1):
        if out_file.exists():
            out_file.unlink()
        render_proc = subprocess.Popen(
            [sys.executable, "-m", "processing.sandbox", str(req_file)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        try:
            render_proc.communicate(timeout=timeout_seconds)
        except subprocess.TimeoutExpired as exc:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(render_proc.pid, signal.SIGKILL)
            render_proc.wait(timeout=5)
            raise ProcessingError("timeout", "Рендер модели превысил лимит времени.") from exc
        if out_file.exists():
            break
        if attempt < attempts:
            print(
                f"[sandbox] render child exited without a result "
                f"(attempt {attempt}/{attempts}, rc={render_proc.returncode}); retrying",
                file=sys.stderr,
                flush=True,
            )

    render_ms = (time.perf_counter() - t1) * 1000.0
    if not out_file.is_file():
        raise ProcessingError("render_failed", "Процесс рендера завершился без результата.")

    res = json.loads(out_file.read_text(encoding="utf-8"))
    if not res.get("ok"):
        raise ProcessingError(
            str(res.get("code", "render_failed")),
            str(res.get("reason", "Не удалось отрендерить превью модели.")),
        )
    if not preview_out.is_file() or preview_out.stat().st_size == 0:
        raise ProcessingError("render_failed", "Рендерер не создал файл превью.")

    # The render itself is done: collect the Chromium tree's zombies now (the
    # periodic worker tick does it too, this keeps the pids budget flat).
    reap_orphan_browsers()

    return SandboxResult(
        glb_path=glb_path,
        preview_webp_path=preview_out,
        vertex_count=int(res["vertex_count"]),
        face_count=int(res["face_count"]),
        bounding_box=res["bounding_box"],
        has_uv=bool(res["has_uv"]),
        parse_ms=parse_ms,
        render_ms=render_ms,
    )


if __name__ == "__main__":
    raise SystemExit(_child_main(sys.argv))
