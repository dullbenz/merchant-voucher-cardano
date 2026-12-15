"""SealDraw V3 prover (spec/sealdraw-v3.md, section 6). For a transcript root
and the release's iteration count T, runs chiavdf 1.2.4's native prover and
emits everything the on-chain verification needs, as JSON:

- d, ell: the discriminant and challenge prime, by chiavdf's derivations;
- y, y_ser, pi: the output form, its BQFC encoding and the proof form;
- hints: for each width (1024: discriminant, 264: challenge), one entry per
  candidate chiavdf skipped: a factor (> 0) or a Miller–Rabin witness (< 0);
- chunks: the signed exponent chunks of pi^ell * x^(2^T mod ell) == y.

Usage: prove_v3.py ROOT_HEX ITERATIONS. Needs chiavdf; the rest is standard
library. LOTBILL_FACTOR_HELPER (an absolute path) optionally replaces
Miller–Rabin witnesses by factors, which are cheaper to check on chain."""
import json
import os
import sys
from math import isqrt
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import chia_compat as cc
from exponent import chunks, refine

MR_STEM = b"SEALDRAW/v3/mr"
MR_ROUNDS = 32
FACTOR_LIMIT = 65535


def mr(n, base):
    odd, s = n - 1, 0
    while odd % 2 == 0:
        odd //= 2
        s += 1
    x = pow(base, odd, n)
    if x in (1, n - 1):
        return True
    for _ in range(s - 1):
        x = x * x % n
        if x == n - 1:
            return True
    return False


def _small_primes(limit=FACTOR_LIMIT):
    sieve = bytearray([1]) * (limit + 1)
    for n in range(2, isqrt(limit) + 1):
        if sieve[n]:
            sieve[n * n::n] = bytes(len(range(n * n, limit + 1, n)))
    return [n for n in range(3, limit + 1, 2) if sieve[n]]


SMALL = _small_primes()


def chain_bases(n, width):
    """The on-chain hash-derived Miller–Rabin bases for candidate n
    (draw.ak `selected`): HashPrime's first raw candidate of
    stem ‖ be(n, width) ‖ be4(k), reduced into [2, n − 2]."""
    bits = 1024 if width == 128 else 264
    for k in range(MR_ROUNDS):
        seed = MR_STEM + n.to_bytes(width, "big") + k.to_bytes(4, "big")
        yield 2 + next(cc.hash_prime_candidates(seed, bits)) % (n - 3)


def search(seed, bits, mask):
    """chiavdf's HashPrime candidates up to the first prime, with a composite
    hint for each skipped one. Returns (prime, hints, searches) where searches
    keeps -n for MR-witnessed entries, as refine() expects."""
    hints, raw = [], []
    for value in cc.hash_prime_candidates(seed, bits):
        n = value
        for b in mask:
            n |= 1 << b
        n |= 1
        if cc.is_probable_prime(n):
            width = 128 if bits == 1024 else 33
            assert all(mr(n, b) for b in chain_bases(n, width)), "on-chain rounds reject a prime"
            raw.append(-n)
            return n, hints, raw
        factor = next((p for p in SMALL if n % p == 0), None)
        if factor is None:
            base = next(b for b in range(2, 1000) if not mr(n, b))
            hints.append(-base)
            raw.append(-n)
        else:
            hints.append(factor)
            raw.append(factor)
    raise ValueError("unreachable")


def signed(r):
    v = int.from_bytes(r[1:], "big")
    return -v if r[0] else v


def prove(root, iterations):
    import chiavdf

    d_text = chiavdf.create_discriminant(root, 1024)
    d = int(d_text, 16)
    p, disc_hints, disc_raw = search(root, 1024, [0, 1, 2, 1023])
    assert -p == d, "discriminant derivation differs from chiavdf"
    out = chiavdf.prove(root, cc.GENERATOR_BQFC, 1024, iterations, "")
    y_ser, pi_ser = out[:100], out[100:]
    y = tuple(map(signed, chiavdf.bqfc_deserialize(d_text, y_ser)))
    pi = tuple(map(signed, chiavdf.bqfc_deserialize(d_text, pi_ser)))
    assert cc.bqfc_serialize(*y) == y_ser, "y is a special encoding; this draw cannot verify"
    ell, ell_hints, ell_raw = search(cc.GENERATOR_BQFC + y_ser, 264, [263])
    assert ell == cc.challenge_prime(y_ser)
    full = lambda f: (*f, (f[1] * f[1] - d) // (4 * f[0]))
    assert cc.verify(d, full(y), full(pi), iterations), "chiavdf proof does not verify"

    hints = {1024: [str(h) for h in disc_hints], 264: [str(h) for h in ell_hints]}
    # refine() reads searches[width] = (stem, values) with the selected prime last.
    refine(hints, {1024: (b"", disc_raw), 264: (b"", ell_raw)}, os.environ.get("LOTBILL_FACTOR_HELPER"))
    f = dict(
        root=root.hex(), iterations=iterations, d=str(d), ell=str(ell),
        y=[str(y[0]), str(y[1])], y_ser=y_ser.hex(), pi=[str(pi[0]), str(pi[1])], hints=hints,
    )
    f["chunks"] = chunks(f, 34)
    return f


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: prove_v3.py ROOT_HEX ITERATIONS")
    root = bytes.fromhex(sys.argv[1])
    iterations = int(sys.argv[2])
    if len(root) != 32 or not 1 <= iterations < 1 << 40:
        raise SystemExit("root must be 32 bytes and iterations positive")
    print(json.dumps(prove(root, iterations)))
