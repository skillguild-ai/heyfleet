#!/usr/bin/env python3
"""Cross-checks test/core/fixtures/encoding-fixtures.json.

Run by hand:  python3 test/core/fixtures/check-encoding-fixtures.py

A second encoder, in another language, written from the docs/design.md
"Wire format v1" table: it re-assembles every fixture's signed bytes from its
input and must get the same hex. It also recomputes each friend code with
hashlib and base64.b32encode (padding stripped). It uses the standard library
only and does not read core/. Exits 1 on any mismatch.
"""
import base64
import hashlib
import json
import struct
import sys
from pathlib import Path

doc = json.loads((Path(__file__).parent / "encoding-fixtures.json").read_text("utf-8"))

KIND = {"card": 1, "hello": 2, "accept": 3, "rotate": 4, "notice": 5, "read": 6, "end": 7}
# The kind end and the wake value 2 of a job: the table "Wire format v1
# additions" in openspec/changes/hand-over-jobs-with-trust-per-friend/design.md.
OUTCOME = {"done": 1, "refused": 2, "failed": 3}
START = {"none": 0, "at-once": 1, "press": 2, "word": 3}


def b(x: bytes) -> bytes:
    return struct.pack(">I", len(x)) + x


def s(x: str) -> bytes:
    return b(x.encode("utf-8", "strict"))


def h(x: str) -> bytes:
    return bytes.fromhex(x)


def payload(kind, p) -> bytes:
    if kind == "card":
        return s(p["address"]) + b(h(p["x25519"])) + b(h(p["mlkem"])) + b(h(p["ed25519"])) + b(h(p["mldsa"]))
    if kind in ("hello", "accept"):
        return b(h(p["request"])) + b(h(p["senderCode"])) + b(h(p["receiverCode"]))
    if kind == "rotate":
        return b(h(p["card"])) + b(h(p["ed25519"])) + b(h(p["mldsa"]))
    if kind == "notice":
        # To chat and reply-to sit between to bot and wake.
        return (
            s(p["fromBot"]) + s(p["toBot"]) + s(p["toChat"]) + s(p["replyTo"])
            + bytes([2 if p.get("job") else 1 if p["wake"] else 0]) + s(p["body"])
        )
    if kind == "read":
        # The id of the notice that was read, and nothing else.
        return b(h(p["notice"]))
    if kind == "end":
        # Id of the job's notice; u8 outcome; u8 start; u64 start time; str result.
        if (p["start"] == "none") != (p["startAt"] == 0):
            raise ValueError("start time is 0 exactly when start is none")
        return (
            b(h(p["notice"])) + bytes([OUTCOME[p["outcome"]], START[p["start"]]])
            + struct.pack(">Q", p["startAt"]) + s(p["result"])
        )
    raise ValueError(kind)


def signed(m) -> bytes:
    return (
        s("heyfleet/1")
        + bytes([KIND[m["kind"]]])
        + b(h(m["from"]))
        + b(h(m["to"]))
        + b(h(m["id"]))
        + struct.pack(">Q", m["created"])
        + struct.pack(">Q", m["expires"])
        + s(m["account"])
        + b(payload(m["kind"], m["payload"]))
    )


bad = 0
for name, fx in doc["messages"].items():
    got = signed(fx["input"]).hex()
    ok = got == fx["hex"]
    bad += not ok
    print(f"{'ok ' if ok else 'BAD'} signed bytes {name} ({len(got) // 2} bytes)")

for who in ("identity", "newKeys"):
    ident = doc[who]
    pub = ident["public"]
    raw = hashlib.sha256(h(ident["id"]) + h(pub["x25519"]) + h(pub["mlkem"]) + h(pub["ed25519"]) + h(pub["mldsa"])).digest()
    code = base64.b32encode(raw).decode().rstrip("=")
    ok = raw.hex() == ident["friendCodeRaw"] and code == ident["friendCode"] and len(code) == 52
    bad += not ok
    print(f"{'ok ' if ok else 'BAD'} friend code {who} {code}")

sys.exit(1 if bad else 0)
