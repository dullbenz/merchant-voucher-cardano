"""Offline tests. No native helper or third-party modules required."""
import copy
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from exponent import refine

class FactorTests(unittest.TestCase):
    def setUp(self):
        # A known factor, two earlier composites and a selected candidate.
        self.searches = {1024: (b"", [3, -77, -91, -101]), 264: (b"", [-35, -103])}
        self.original = {1024: ["3", "-2", "-3"], 264: ["-2"]}
        self.hints = copy.deepcopy(self.original)
        self.path = "/fixture/factors"

    @patch("subprocess.run")
    def test_opt_in_only(self, run):
        for path in (None, "", "lotbill-factors", "./lotbill-factors"):
            refine(self.hints, self.searches, path)
        refine({264: ["5"]}, {264: (b"", [5, -103])}, self.path)
        run.assert_not_called()
        self.assertEqual(self.hints, self.original)

    @patch("subprocess.run")
    def test_earlier_only_and_pinned_budget(self, run):
        run.return_value.stdout = b"7 pm1\n0 mr\n5 ecm-1000-6-1\n"
        refine(self.hints, self.searches, self.path)
        run.assert_called_once_with([self.path, "4"], input=b"77\n91\n35\n",
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={}, check=True, timeout=45)
        self.assertEqual(self.hints, {1024: ["3", "7", "-3"], 264: ["5"]})

    @patch("subprocess.run")
    def test_batch_cap(self, run):
        run.return_value.stdout = b"7 pm1-extra\n" * 96
        hints = {1024: ["-2"] * 99}
        refine(hints, {1024: (b"", [-77] * 99 + [-101])}, self.path)
        self.assertEqual(run.call_args.kwargs["input"], b"77\n" * 96)
        self.assertEqual(hints[1024], ["7"] * 96 + ["-2"] * 3)

    @patch("subprocess.run")
    def test_no_partial_result_on_invalid_reply(self, run):
        for bad in (b"", b"0 mr\n0 mr\n", b"1 pm1\n", b"35 pm1\n",
                    b"-5 pm1\n", b"11 pm1\n", b"5 unknown\n", b"5 \xff\n",
                    b"5 pm1 extra\n", b"9" * 5000 + b" pm1\n"):
            with self.subTest(size=len(bad)):
                run.return_value.stdout = b"7 pm1\n13 pm1\n" + bad
                refine(self.hints, self.searches, self.path)
                self.assertEqual(self.hints, self.original)

        run.return_value.stdout = b"13 pm1\n7 pm1\n0 mr\n"  # swapped
        refine(self.hints, self.searches, self.path)
        self.assertEqual(self.hints, self.original)

    @patch("subprocess.run")
    def test_failure_and_timeout(self, run):
        for err in (PermissionError(), FileNotFoundError(), subprocess.TimeoutExpired("h",45),
                    subprocess.CalledProcessError(1, "h")):
            run.side_effect = err
            refine(self.hints, self.searches, self.path)
            self.assertEqual(self.hints, self.original)

    @unittest.skipUnless(__import__("importlib").util.find_spec("chiavdf"), "chiavdf not installed")
    def test_missing_and_failed_cli_are_byte_identical(self):
        # Exercise the prover's CLI, including a helper with a real nonzero exit.
        key = "LOTBILL_FACTOR_HELPER"
        args = [sys.executable, "-B", str(Path(__file__).with_name("prove_v3.py")), "00" * 32, "1000"]
        def invoke(extra):
            return subprocess.check_output(args, env={"PATH":os.environ["PATH"], **extra}, timeout=60)
        default = invoke({})
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp).resolve() / "failed"
            self.assertEqual(invoke({key:str(path)}), default)
            path.write_text("#!/bin/sh\necho '7 pm1'\nexit 17\n")
            path.chmod(0o700)
            self.assertEqual(invoke({key:str(path)}), default)

if __name__ == "__main__":
    unittest.main()
