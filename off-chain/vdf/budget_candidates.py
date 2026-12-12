"""Candidate and composite-witness accounting for the Piece A budget experiment."""
from hashlib import blake2b
from math import isqrt
from hints import product


def hash256(data):
    return blake2b(data, digest_size=32).digest()


def expand(tag, prefix, i, bits):
    stem = tag + prefix + i.to_bytes(4, "big")
    blocks = (hash256(stem + bytes([j])) for j in range((bits + 255) // 256))
    return int.from_bytes(b"".join(blocks)[:bits // 8], "big")


def mr(n, base):
    odd = n - 1
    while odd % 2 == 0:
        odd //= 2
    x = pow(base, odd, n)
    while x not in (1, n - 1) and odd < n - 1:
        x = x * x % n
        odd *= 2
    return x == n - 1 or (odd % 2 == 1 and x == 1)


def first(tag, prefix, bits, mask, factor_limit, rounds, searches=None):
    # Positive entries are factors. Negative entries are expected candidate
    # values for the separate modular-power tests, never proof of primality.
    if searches is not None:
        searches[bits] = (tag + prefix, [])
    sieve = bytearray([1]) * (factor_limit + 1)
    for n in range(2, isqrt(factor_limit) + 1):
        if sieve[n]:
            sieve[n*n::n] = bytes(len(range(n*n, factor_limit + 1, n)))
    factors = [n for n in range(3, factor_limit + 1, 2) if sieve[n]]
    small = large = 0
    for i in range(2**32):
        n = expand(tag, prefix, i, bits) | 1 << (bits - 1) | mask
        factor = next((p for p in factors if n % p == 0), None)
        if searches is not None:
            searches[bits][1].append(factor or -n)
        if factor is not None:
            small += 1
            continue
        primality = []
        for k in range(32):
            stem = n.to_bytes(bits // 8, "big") + k.to_bytes(4, "big")
            base = 2 + expand(b"LOTBILL/v2/mr", stem, 0, bits) % (n - 3)
            primality.append((bits, n, base))
            if not mr(n, base):
                rounds.append(primality[-1])
                large += 1
                break
        else:
            rounds.extend(primality)
            return n, small, large
    raise ValueError("candidate counter exhausted")


def canonical_vector(root, iterations, factor_limit=65535, rounds=None, searches=None):
    if rounds is None:
        rounds = []
    p, ds, dm = first(b"LOTBILL/v2/disc", root, 1024, 7, factor_limit, rounds, searches)
    d, x = -p, (2, 1)
    y = x
    for _ in range(iterations):
        y, _ = product(d, y, y)
    encoded = b"".join(n.to_bytes(65, "big", signed=True) for n in (*x, *y))
    ell, es, em = first(b"LOTBILL/v2/ell", encoded, 264, 1, factor_limit, rounds, searches)
    pi = (1, 1)
    for bit in bin((1 << iterations) // ell)[2:]:
        pi, _ = product(d, pi, pi)
        if bit == "1":
            pi, _ = product(d, pi, x)
    return {"T": iterations, "discriminant": d, "proof_ab": pi, "y_ab": y}, ell, (ds, dm, es, em)


def power_tests(rounds):
    tests = ["use aiken/builtin"]
    for i, (bits, n, base) in enumerate(rounds):
        odd = n - 1
        while odd % 2 == 0:
            odd //= 2
        residue = pow(base, odd, n)
        tests.append(f"test modexp_{bits}_{i}() {{ builtin.exp_mod_integer({base}, {odd}, {n}) == {residue} }}")
    return "\n".join(tests)


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--factor-limit", type=int, default=65535)
    args = parser.parse_args()
    rounds = []
    canonical_vector(bytes(32), 1024, args.factor_limit, rounds)
    print(power_tests(rounds))
