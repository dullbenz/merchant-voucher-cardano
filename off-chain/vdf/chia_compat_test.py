"""Checks chia_compat.py against chiavdf 1.2.4. Needs chiavdf installed;
skips (exit 0 with a message) when it is not."""
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
import chia_compat as cc

try:
    import chiavdf
except ImportError:
    print("chiavdf not installed: skipped")
    sys.exit(0)


def form(d_text, D, data):
    raw_a, raw_b = chiavdf.bqfc_deserialize(d_text, data)
    def signed(r):
        v = int.from_bytes(r[1:], "big")
        return -v if r[0] else v
    a, b = signed(raw_a), signed(raw_b)
    return a, b, (b * b - D) // (4 * a)


def main(cases=6):
    for i in range(cases):
        seed = os.urandom(32)
        d_text = chiavdf.create_discriminant(seed, 1024)
        D = int(d_text, 16)
        assert cc.discriminant(seed) == D, "discriminant"
        T = 2000 + 1237 * i
        out = chiavdf.prove(seed, cc.GENERATOR_BQFC, 1024, T, "")
        y_bytes, proof_bytes = out[:100], out[100:]
        y, proof = form(d_text, D, y_bytes), form(d_text, D, proof_bytes)
        assert cc.bqfc_serialize(y[0], y[1]) == y_bytes, "y serialization"
        assert cc.bqfc_serialize(proof[0], proof[1]) == proof_bytes, "proof serialization"
        assert cc.verify(D, y, proof, T), "valid proof"
        assert not cc.verify(D, y, proof, T + 1), "wrong T"
    print(f"chia_compat matches chiavdf: {cases} cases")


if __name__ == "__main__":
    main()
