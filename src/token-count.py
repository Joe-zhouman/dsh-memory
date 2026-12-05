#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Count GLM tokens per line for the memory index gate.

Reads one JSON request on stdin: ``{"tokenizer": "<tokenizer.json>", "texts": [...]}``.
Writes ``{"counts": [[n, ...], ...]}`` on stdout: one array per input text, one count
per line (split on ``"\\n"``, a trailing ``"\\r"`` dropped so CRLF files count the text
the model reads). Exits non-zero with a reason on stderr when the tokenizer cannot be
loaded; the gate fails open on any non-zero exit, so this script never decides policy
by itself.
"""

import json
import sys


def fail(message):
    """Report a reason on stderr and exit, which the caller treats as "skip"."""
    print("token-count: " + message, file=sys.stderr)
    sys.exit(2)


def main():
    """Read one request, count every line of every text, write the response."""
    try:
        request = json.load(sys.stdin)
    except Exception as error:  # noqa: BLE001 - any malformed request means "skip"
        fail("bad request: " + str(error))
    if not isinstance(request, dict):
        fail("bad request: not an object")
    path = request.get("tokenizer")
    texts = request.get("texts")
    if not isinstance(path, str) or not path:
        fail("bad request: tokenizer missing")
    if not isinstance(texts, list) or not all(isinstance(text, str) for text in texts):
        fail("bad request: texts missing")

    try:
        from tokenizers import Tokenizer
    except Exception as error:  # noqa: BLE001 - a missing package is a skipped check
        fail("tokenizers unavailable: " + str(error))
    try:
        tokenizer = Tokenizer.from_file(path)
    except Exception as error:  # noqa: BLE001 - a broken file is a skipped check
        fail("tokenizer unreadable: " + str(error))

    counts = []
    for text in texts:
        counts.append([
            len(tokenizer.encode(line[:-1] if line.endswith("\r") else line).ids)
            for line in text.split("\n")
        ])
    json.dump({"counts": counts}, sys.stdout)


if __name__ == "__main__":
    main()
