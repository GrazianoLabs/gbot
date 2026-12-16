#!/usr/bin/env python3
# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

"""A command grader: gbot writes the sample as JSON on stdin and reads {"score", "reason"} from the last stdout line.

It checks the file the agent wrote in its working directory: receipt.txt names the bread and the right total.
"""
import json
import os
import sys

run = json.load(sys.stdin)
path = os.path.join(run["workdir"], "receipt.txt")
if not os.path.exists(path):
    print(json.dumps({"score": 0, "reason": "no receipt.txt in the working directory"}))
    sys.exit(0)

text = open(path, encoding="utf-8").read().lower()
checks = {"names the bread": "bread" in text, "total 4.50": "4.50" in text or "4.5 " in text + " "}
passed = [name for name, ok in checks.items() if ok]
failed = [name for name, ok in checks.items() if not ok]
print(json.dumps({
    "score": len(passed) / len(checks),
    "reason": "receipt is right" if not failed else "receipt " + ", ".join("does not " + name for name in failed),
}))
