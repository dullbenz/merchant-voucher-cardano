"""Known-answer vectors for the LotBill hashes and encodings (spec/lottery.md).

An implementation independent of the Aiken validator and of the off-chain
TypeScript: Python's hashlib.blake2b with a 32-byte digest. The validator's
`vector_*` tests and the off-chain tests must reproduce these values.

    python3 -I off-chain/scripts/hash-vectors.py > spec/vectors/hashes.json
"""

import hashlib
import json


def blake2b_256(data: bytes) -> bytes:
    return hashlib.blake2b(data, digest_size=32).digest()


def be(n: int, width: int) -> bytes:
    return n.to_bytes(width, "big")  # raises OverflowError instead of truncating


NETWORK_MAGIC = 1
POLICY = bytes.fromhex("11" * 28)
SEED_TX_ID = bytes.fromhex("a0" * 31 + "01")
SEED_INDEX = 3
ORDER_TX_ID = bytes.fromhex("b0" * 31 + "02")
ORDER_INDEX = 1

draw_id = blake2b_256(SEED_TX_ID + be(SEED_INDEX, 4))[:24]
acc0 = [
    blake2b_256(b"LOTBILL/v1/shard" + be(NETWORK_MAGIC, 4) + POLICY + draw_id + be(i, 1))
    for i in (0, 1)
]
receipt = draw_id + be(1, 1) + be(5, 4) + be(3, 3)
acc1_after_fill = blake2b_256(acc0[1] + receipt + ORDER_TX_ID + be(ORDER_INDEX, 4))
sold = [0, 8]
accs = [acc0[0], acc1_after_fill]
root = blake2b_256(
    b"LOTBILL/v1/transcript"
    + be(NETWORK_MAGIC, 4)
    + POLICY
    + draw_id
    + be(2, 1)
    + be(0, 1) + accs[0] + be(sold[0], 4)
    + be(1, 1) + accs[1] + be(sold[1], 4)
)

print(json.dumps({
    "generator": "off-chain/scripts/hash-vectors.py (Python hashlib.blake2b, digest_size=32)",
    "evidence_class": "Known-answer (independent implementation)",
    "inputs": {
        "network_magic": NETWORK_MAGIC,
        "policy": POLICY.hex(),
        "seed_tx_id": SEED_TX_ID.hex(),
        "seed_index": SEED_INDEX,
        "receipt": {"shard": 1, "start": 5, "qty": 3},
        "order_tx_id": ORDER_TX_ID.hex(),
        "order_index": ORDER_INDEX,
        "sold": sold,
    },
    "draw_id": draw_id.hex(),
    "acc0": [a.hex() for a in acc0],
    "receipt_name": receipt.hex(),
    "acc1_after_fill": acc1_after_fill.hex(),
    "transcript_root": root.hex(),
}, indent=2))
