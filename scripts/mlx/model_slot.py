"""A shared, process-scoped MLX model slot for the two loopback servers."""
import fcntl
import gc
import time
from contextlib import contextmanager
from http.server import HTTPServer
from pathlib import Path

import mlx.core as mx

ROOT = Path.home() / ".manas-mlx"
IDLE_SECONDS = 60


class StagedServer(HTTPServer):
    """Both servers are single-threaded. The kernel releases locks on exit."""

    def __init__(self, address, handler, load_model, drop_model, idle_by_model=None):
        super().__init__(address, handler)
        self.idle_by_model = idle_by_model or {}
        self.load_model = load_model
        self.drop_model = drop_model
        self.slot = (ROOT / "model.lock").open("a")
        self.waiters = (ROOT / "waiting.lock").open("a")
        self.loaded = None
        self.last_used = 0
        mx.set_cache_limit(512 * 1024**2)

    def status(self):
        return dict(ready=True, loaded=self.loaded, active_bytes=mx.get_active_memory(),
                    cache_bytes=mx.get_cache_memory(), peak_bytes=mx.get_peak_memory(),
                    cooldown_seconds=0)

    def _contended(self):
        # A second process holds a shared lock while waiting for the GPU.
        try:
            fcntl.flock(self.waiters, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(self.waiters, fcntl.LOCK_UN)
        return False

    def _release(self):
        mx.synchronize()
        self.drop_model()
        gc.collect()
        mx.clear_cache()
        print("Unloaded", self.loaded, "active bytes", mx.get_active_memory(), flush=True)
        self.loaded = None
        fcntl.flock(self.slot, fcntl.LOCK_UN)

    def service_actions(self):
        if self.loaded and (time.monotonic() - self.last_used >= self.idle_by_model.get(self.loaded, IDLE_SECONDS) or self._contended()):
            self._release()

    def _acquire(self, name):
        if self.loaded and self.loaded != name:
            self._release()
        if self.loaded:
            return
        fcntl.flock(self.waiters, fcntl.LOCK_SH)
        try:
            fcntl.flock(self.slot, fcntl.LOCK_EX)
        finally:
            fcntl.flock(self.waiters, fcntl.LOCK_UN)
        self.loaded = name
        try:
            self.load_model(name)
        except Exception:
            self._release()
            raise
        print("Loaded", name, "active bytes", mx.get_active_memory(), flush=True)

    @contextmanager
    def use(self, name):
        self._acquire(name)
        try:
            yield
        finally:
            mx.synchronize()
            self.last_used = time.monotonic()
            self.service_actions()
