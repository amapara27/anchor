"""Exclusive MLX suite worker. stdout is versioned NDJSON; timings are not HTTP latency."""
import contextlib
from functools import partial
import gc
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import platform
import queue
import re
import sys
import threading
import time

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false")
PROTOCOL = 1
origin = time.perf_counter_ns()
commands = queue.Queue()


def emit(kind, **fields):
    print(json.dumps(dict(kind=kind, worker_ns=time.perf_counter_ns() - origin, **fields), allow_nan=False), flush=True)


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def checkpoint(path):
    config = json.loads((path / "config.json").read_text())
    if config.get("model_file") is not None:
        raise ValueError("Custom MLX model code is not supported")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", config.get("model_type", "")):
        raise ValueError("The checkpoint must name a built-in MLX-LM model type")
    if not list(path.glob("*.safetensors")):
        raise ValueError("Choose a local MLX checkpoint with safetensors weights")
    files = [p for p in sorted(path.iterdir()) if p.is_file() and p.suffix in (".json", ".safetensors", ".model", ".tiktoken", ".jinja", ".txt")]
    records = [dict(name=p.name, bytes=p.stat().st_size, sha256=digest(p)) for p in files]
    return records, config


def memory(mx):
    return dict(active_bytes=mx.get_active_memory(), cache_bytes=mx.get_cache_memory(), peak_bytes=mx.get_peak_memory())


def watch_parent():
    # A crashed host must not strand a GPU worker; the host keeps stdin open while alive.
    pending = b""
    while chunk := os.read(sys.stdin.fileno(), 4096):
        pending += chunk
        while b"\n" in pending:
            line, pending = pending.split(b"\n", 1)
            try:
                commands.put(json.loads(line))
            except ValueError:
                commands.put({"error": "invalid host command"})
    os._exit(2)


def validate(mx, stream):
    mx.synchronize(stream)
    mx.clear_cache()
    baseline = memory(mx)
    live = mx.ones((2 * 1024 * 1024,), dtype=mx.float32)
    mx.eval(live)
    mx.synchronize(stream)
    resident = memory(mx)
    mx.reset_peak_memory()
    reset = memory(mx)
    extra = mx.ones((4 * 1024 * 1024,), dtype=mx.float32)
    mx.eval(extra)
    mx.synchronize(stream)
    allocated = memory(mx)
    del extra
    gc.collect()
    mx.synchronize(stream)
    freed = memory(mx)
    mx.clear_cache()
    cleared = memory(mx)
    del live
    gc.collect()
    mx.synchronize(stream)
    mx.clear_cache()

    a = mx.full((512, 512), 1 / 512, dtype=mx.float32)
    mx.eval(a)
    mx.synchronize(stream)
    start = time.perf_counter_ns()
    z = a
    for _ in range(8):
        z = z @ a
    built = time.perf_counter_ns()
    mx.eval(z)
    mx.synchronize(stream)
    completed = time.perf_counter_ns()
    value = z[0, 0].item()
    auxiliary = mx.new_stream(mx.gpu)
    with mx.stream(auxiliary):
        other = a @ a
        mx.async_eval(other)
    mx.synchronize(auxiliary)
    other_value = other[0, 0].item()
    checks = dict(
        live_allocation=resident["active_bytes"] >= baseline["active_bytes"] + 8 * 1024**2,
        reset_preserves_live=reset["active_bytes"] == resident["active_bytes"] and reset["peak_bytes"] in (0, reset["active_bytes"]),
        allocation_peak=allocated["peak_bytes"] >= allocated["active_bytes"] >= resident["active_bytes"] + 16 * 1024**2,
        release_and_cache=freed["active_bytes"] < allocated["active_bytes"] and freed["peak_bytes"] == allocated["peak_bytes"] and cleared["cache_bytes"] <= freed["cache_bytes"],
        evaluated_output=math.isclose(value, 1 / 512, rel_tol=1e-5) and start < built < completed,
        explicit_auxiliary_stream=math.isclose(other_value, 1 / 512, rel_tol=1e-5),
    )
    emit("boundary_validation", checks=checks, baseline=baseline, live=resident, reset=reset, allocated=allocated,
         freed=freed, cleared=cleared, allocation_bytes=[8 * 1024**2, 16 * 1024**2],
         graph_build_ns=built - start, evaluation_and_sync_ns=completed - built,
         completed_work_ns=completed - start, expected_value=1 / 512, value=value, auxiliary_value=other_value,
         stream=str(stream), auxiliary_stream=str(auxiliary), reset_behavior="zero" if reset["peak_bytes"] == 0 else "live_baseline")
    if not all(checks.values()):
        raise ValueError("MLX timing/allocator boundary validation failed")


def main():
    request = json.loads(sys.stdin.readline())
    protocol = request.get("protocol_version")
    if protocol not in (1, 2):
        raise ValueError("Unsupported MLX worker protocol")
    path = Path(request["model_path"]).expanduser().resolve(strict=True)
    files, config = checkpoint(path)
    text_config = config.get("text_config", config)
    capacity = next((text_config.get(key) for key in ("max_position_embeddings", "max_sequence_length", "seq_length", "max_seq_len", "n_positions")
                     if isinstance(text_config.get(key), int) and text_config[key] > 0), None)
    vocab_size = text_config.get("vocab_size", config.get("vocab_size"))
    if capacity is None or not isinstance(vocab_size, int) or vocab_size <= 0:
        raise ValueError("The checkpoint must report its context capacity and vocabulary size")
    with contextlib.redirect_stdout(sys.stderr):
        import mlx.core as mx
        from mlx_lm import load as mlx_load
        from mlx_lm.models.cache import make_prompt_cache
        import mlx_lm.models.cache as cache_module
        import mlx_lm.utils as utils
        utils._get_classes(config)
    # MLX-LM re-reads config.json at load; force off its separate custom-code hook.
    load = partial(mlx_load, model_config={"model_file": None},
                   tokenizer_config={"trust_remote_code": False, "local_files_only": True}, lazy=True)
    if not mx.metal.is_available():
        raise ValueError("Native MLX measurements require an Apple Silicon GPU")
    stream = mx.new_stream(mx.gpu)
    versions = {name: importlib.metadata.version(name) for name in ("mlx", "mlx-lm", "transformers")}
    source_paths = {name: Path(module.__file__) for name, module in (("worker", sys.modules[__name__]), ("mlx_core", mx), ("cache", cache_module), ("loader", utils))}
    # Shared architecture helpers also affect generation and must be fingerprinted.
    source_paths.update({"mlx_lm/" + str(p.relative_to(Path(utils.__file__).parent)): p
                         for p in Path(utils.__file__).parent.rglob("*.py")})
    source_paths.update(lock=Path(__file__).with_name("uv.lock"), project=Path(__file__).with_name("pyproject.toml"), suite=Path(__file__).with_name("suite.py"), python_version=Path(__file__).with_name(".python-version"))
    source_paths["generator"] = Path(utils.__file__).with_name("generate.py")
    for binary in (Path(mx.__file__).parent / "lib").glob("*"):
        if binary.is_file() and binary.suffix in (".dylib", ".metallib"):
            source_paths[binary.name] = binary
    sources = {name: digest(p) for name, p in source_paths.items()}
    identity = dict(model_files=files, model_digest=hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
                    versions=versions, python=platform.python_version(), platform=platform.platform(), sources=sources,
                    device=mx.device_info(), quantization=config.get("quantization"), model_type=config["model_type"],
                    context_capacity=capacity, vocab_size=vocab_size, stream=str(stream), worker_pid=os.getpid())
    tokenizer_files = [f for f in files if "token" in f["name"] or f["name"].endswith((".jinja", ".model", ".tiktoken")) or f["name"] == "merges.txt"]
    identity["tokenizer_fingerprint"] = hashlib.sha256(json.dumps(tokenizer_files, sort_keys=True).encode()).hexdigest()
    emit("manifest", protocol_version=protocol, identity=identity)
    if json.loads(sys.stdin.readline()) != {"run": True}:
        raise ValueError("Missing frozen-plan acknowledgement")
    threading.Thread(target=watch_parent, daemon=True).start()
    from suite import run_suite
    run_suite(request, path, files, config, identity, source_paths, mx, stream, load, make_prompt_cache)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        emit("error", error=f"{type(error).__name__}: {error}")
        sys.exit(1)
