"""Exercise scheduling with temporary locks, no GPU, weights or network."""
import fcntl
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

# The coordinator uses only the memory-management API. Isolate tests from
# the Studio's active MLX runtime, including on machines without Metal.
with patch.dict(sys.modules, {"mlx": Mock(), "mlx.core": Mock()}):
    import model_slot


class SlotTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.enterContext(patch.object(model_slot, "ROOT", self.root))
        self.enterContext(patch.object(model_slot.StagedServer, "server_bind"))
        self.enterContext(patch.object(model_slot.StagedServer, "server_activate"))
        self.clock = self.enterContext(patch.object(model_slot, "time"))
        self.now = 100
        self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance
        self.events = []
        self.server = model_slot.StagedServer(("127.0.0.1", 0), None, self.events.append,
                                              lambda: self.events.append("release"))
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.slot.close)
        self.addCleanup(self.server.waiters.close)

    def advance(self, seconds):
        self.now += seconds

    def test_extended_embedding_idle(self):
        self.server.idle_by_model = {"embed": 600}
        with self.server.use("embed"):
            pass
        self.advance(599)
        self.server.service_actions()
        self.assertEqual(self.server.loaded, "embed")
        self.advance(1)
        self.server.service_actions()
        self.assertIsNone(self.server.loaded)

    def test_reuse_and_switch(self):
        for name in ("embed", "embed", "rank"):
            with self.server.use(name):
                pass
        self.assertEqual(self.events, ["embed", "release", "rank"])
        self.advance(60)
        self.server.service_actions()
        self.assertIsNone(self.server.loaded)

    def test_waiting_service_gets_slot_after_batch(self):
        with (self.root / "waiting.lock").open("a") as waiter, (self.root / "model.lock").open("a") as peer:
            with self.server.use("embed"):
                fcntl.flock(waiter, fcntl.LOCK_SH)
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(peer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.events, ["embed", "release"])
            fcntl.flock(peer, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_consecutive_batches_start_without_cooldown(self):
        with self.server.use("embed"):
            self.advance(10)
        with self.server.use("embed"):
            self.assertEqual(self.now, 110)
        self.clock.sleep.assert_not_called()
        self.assertEqual(self.events, ["embed"])
        self.assertEqual(self.server.status()["cooldown_seconds"], 0)

    def test_load_failure_releases_lock(self):
        self.server.load_model = Mock(side_effect=RuntimeError("failed"))
        with self.assertRaises(RuntimeError), self.server.use("rank"):
            self.fail("unexpected inference")
        with (self.root / "model.lock").open("a") as peer:
            fcntl.flock(peer, fcntl.LOCK_EX | fcntl.LOCK_NB)


if __name__ == "__main__":
    unittest.main()
