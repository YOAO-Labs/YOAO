"""Checks for Linux hosts with and without CONFIG_CHECKPOINT_RESTORE."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import linux_pidfd
import worktree_runtime


@unittest.skipUnless(sys.platform == "linux", "requires Linux procfs")
class WorktreeChildrenTests(unittest.TestCase):
    def test_missing_children_file_includes_live_and_unreaped_children(self):
        with (
            subprocess.Popen(["sleep", "60"]) as live,
            subprocess.Popen(["true"]) as exited,
        ):
            try:
                os.waitid(os.P_PID, exited.pid, os.WEXITED | os.WNOWAIT)
                with patch.object(Path, "stat", side_effect=FileNotFoundError):
                    found = worktree_runtime._direct_children()
                self.assertTrue({live.pid, exited.pid} <= found)
                self.assertNotIn(os.getpid(), found)
                self.assertEqual(exited.wait(), 0)
                self.assertNotIn(
                    exited.pid, linux_pidfd._children_by_parent(os.getpid())
                )
            finally:
                live.terminate()

    def test_permission_failure_does_not_claim_settlement(self):
        with patch.object(Path, "stat", side_effect=PermissionError):
            with self.assertRaises(PermissionError):
                worktree_runtime._direct_children()

    def test_native_scan_unions_threads_and_requires_stable_tasks(self):
        with tempfile.TemporaryDirectory() as root:
            tasks = [Path(root) / name for name in ("a", "b")]
            for task, ids in zip(tasks, ("11 12", "13")):
                task.mkdir()
                (task / "children").write_text(ids)
            with patch.object(Path, "stat", return_value=None):
                self.assertEqual(linux_pidfd.process_children(1, tasks), {11, 12, 13})
                (tasks[0] / "children").unlink()
                with self.assertRaises(FileNotFoundError):
                    linux_pidfd.process_children(1, tasks)
                self.assertEqual(
                    linux_pidfd.process_children(1, tasks, allow_exited_tasks=True),
                    {13},
                )
