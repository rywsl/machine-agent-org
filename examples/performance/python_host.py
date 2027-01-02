"""Offline, disposable Python host. Only the runner's pinned build is accepted."""
import cProfile
import ctypes as c
import hashlib
import json
import os
import platform
import pstats
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

MAX = 16 * 1024 * 1024
WARMUP = 4
SAMPLES = 21


def python_sad(a, b):
    if len(a) != len(b) or len(a) > MAX:
        raise ValueError("frame_length")
    return sum(abs(x - y) for x, y in zip(a, b, strict=True))


def load():
    path = Path.cwd() / ("motion.dll" if os.name == "nt" else "libmotion.so")
    if hashlib.sha256(path.read_bytes()).hexdigest() != sys.argv[2]:
        raise ValueError("artifact_pin")
    lib = c.CDLL(str(path))
    lib.motion_abi.argtypes = []
    lib.motion_abi.restype = c.c_uint32
    if lib.motion_abi() != 1:
        raise ValueError("abi_version")
    lib.motion_sad.argtypes = [c.c_char_p, c.c_uint32, c.c_char_p, c.c_uint32]
    lib.motion_sad.restype = c.c_uint32

    def rust_sad(a, b):
        if len(a) > MAX or len(b) > MAX:
            raise ValueError("frame_length")
        score = lib.motion_sad(a, len(a), b, len(b))
        if score == 0xFFFFFFFF:
            raise ValueError("frame_length")
        return score

    return rust_sad


def verify(rust_sad):
    for a, b, golden in [(b"", b"", 0), (b"\0", b"\xff", 255),
                         (bytes([0, 127, 255]), bytes([255, 126, 0]), 511)]:
        assert python_sad(a, b) == rust_sad(a, b) == golden
    for implementation in [python_sad, rust_sad]:
        try:
            implementation(b"a", b"")
            raise AssertionError("mismatched lengths accepted")
        except ValueError as error:
            assert str(error) == "frame_length"
    rng = random.Random(42)
    cases = [(rng.randbytes(n), rng.randbytes(n)) for n in range(257)]
    with ThreadPoolExecutor(max_workers=4) as workers:
        actual = list(workers.map(lambda pair: rust_sad(*pair), cases))
    assert actual == [python_sad(*pair) for pair in cases]
    assert rust_sad(bytes(MAX), b"\xff" * MAX) == MAX * 255
    return {"golden": 3, "differential": len(cases), "workers": 4, "maxScore": MAX * 255}


def frames():
    return Path("first.gray").read_bytes(), Path("second.gray").read_bytes()


def pipeline(kernel):
    a, b = frames()
    score = kernel(a, b)
    return json.dumps({"pixels": len(a), "sad": score, "changed": score > 30 * len(a)}, separators=(",", ":"))


def peak_rss():
    if os.name == "nt":
        counters = (c.c_size_t * 10)()
        success = c.windll.psapi.GetProcessMemoryInfo(c.c_void_p(-1), counters, c.sizeof(counters))
        if not success:
            raise OSError("working set unavailable")
        return counters[1]  # DWORD cb / PageFaultCount then SIZE_T PeakWorkingSetSize on x64
    import resource
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024


def benchmark():
    a, b = frames()
    expected = pipeline(python_sad)
    score = json.loads(expected)["sad"]
    profile = cProfile.Profile()
    assert profile.runcall(pipeline, python_sad) == expected
    stats = pstats.Stats(profile)
    cumulative = next(entry[3] for key, entry in stats.stats.items() if key[2] == "python_sad")
    before = time.perf_counter_ns()
    rust_sad = load()
    load_ms = (time.perf_counter_ns() - before) / 1e6
    checks = verify(rust_sad)
    measurements = {
        "baselineKernel": (lambda: python_sad(a, b), score),
        "rustKernel": (lambda: rust_sad(a, b), score),
        "baseline": (lambda: pipeline(python_sad), expected),
        "candidate": (lambda: pipeline(rust_sad), expected),
    }
    samples = {name: [] for name in measurements}
    cpu_start = time.process_time_ns()
    start = time.perf_counter_ns()
    for epoch in range(-WARMUP, SAMPLES):
        for name in list(measurements)[::1 if epoch % 2 else -1]:
            operation, reference = measurements[name]
            tick = time.perf_counter_ns()
            result = operation()
            elapsed = (time.perf_counter_ns() - tick) / 1e6
            assert result == reference
            if epoch >= 0:
                samples[name].append(elapsed)
    return {
        "runtime": platform.python_implementation() + " " + platform.python_version(),
        "profile": {"tool": "cProfile", "function": "python_sad", "cumulativeMs": cumulative * 1000,
                    "profiledTotalMs": stats.total_tt * 1000},
        "checks": checks, "loadMs": load_ms, "samplesMs": samples, "warmup": WARMUP,
        "iterations": 1, "result": expected, "cpuMs": (time.process_time_ns() - cpu_start) / 1e6,
        "elapsedMs": (time.perf_counter_ns() - start) / 1e6, "peakRssBytes": peak_rss(),
    }


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("verification must be enabled")
    if sys.argv[1] == "benchmark":
        print(json.dumps(benchmark()))
    elif sys.argv[1] == "once":
        print(pipeline(load()))
    elif sys.argv[1] == "baseline":
        print(pipeline(python_sad))
    else:
        raise ValueError("unknown operation")
