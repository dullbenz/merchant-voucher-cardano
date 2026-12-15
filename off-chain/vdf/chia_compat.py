"""Reference implementation of the chiavdf 1.2.4 derivations SealDraw V3
verifies on chain (spec/sealdraw-v3.md, section 6). Pure Python, no
dependencies; chia_compat_test.py checks it against chiavdf itself.

- discriminant(seed)        = CreateDiscriminant(seed, 1024)
- bqfc_serialize(a, b)      = SerializeForm (100-byte compressed form)
- challenge_prime(y_bytes)  = GetB(D, x, y) for the generator x
- verify(...)               = pi^ell * x^(2^T mod ell) == y
"""
import hashlib
import math

GENERATOR_BQFC = bytes([0x08]) + bytes(99)
FORM_SIZE = 100


def is_probable_prime(n, rounds=40):
    if n < 2:
        return False
    for p in (2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37):
        if n % p == 0:
            return n == p
    d, s = n - 1, 0
    while d % 2 == 0:
        d //= 2
        s += 1
    # Deterministic bases derived from n, so results are reproducible.
    for k in range(rounds):
        a = 2 + int.from_bytes(hashlib.sha256(n.to_bytes((n.bit_length() + 7) // 8, "big") + k.to_bytes(4, "big")).digest(), "big") % (n - 3)
        x = pow(a, d, n)
        if x in (1, n - 1):
            continue
        for _ in range(s - 1):
            x = x * x % n
            if x == n - 1:
                break
        else:
            return False
    return True


def hash_prime_candidates(seed, length):
    """Yield chiavdf HashPrime's successive candidates (before the primality test)."""
    width = len(seed)
    sprout = int.from_bytes(seed, "big")
    modulus = 1 << (8 * width)
    while True:
        blob = b""
        while len(blob) * 8 < length:
            sprout = (sprout + 1) % modulus
            digest = hashlib.sha256(sprout.to_bytes(width, "big")).digest()
            blob += digest[: length // 8 - len(blob)]
        yield int.from_bytes(blob, "big")


def hash_prime(seed, length, bitmask):
    for p in hash_prime_candidates(seed, length):
        for b in bitmask:
            p |= 1 << b
        p |= 1
        if is_probable_prime(p):
            return p


def discriminant(seed, bits=1024):
    return -hash_prime(seed, bits, [0, 1, 2, bits - 1])


def xgcd_partial(r2, r1, bound):
    """Flint's mpz_xgcd_partial: Euclid on (r2, r1) until r1 <= bound."""
    co2, co1 = 0, -1
    while r1 != 0 and r1 > bound:
        q = r2 // r1
        r2, r1 = r1, r2 - q * r1
        co2, co1 = co1, co2 - q * co1
    if r2 < 0:
        co2, co1, r2, r1 = -co2, -co1, -r2, -r1
    return co2, co1, r2, r1


def _le(n, size):
    n = abs(n)
    raw = n.to_bytes((n.bit_length() + 7) // 8, "little") if n else b""
    if len(raw) > size:
        raise ValueError("field too wide")
    return raw + bytes(size - len(raw))


def bqfc_serialize(a, b, d_bits=1024):
    """chiavdf bqfc_serialize for a reduced form (a, b)."""
    if b == 1 and a <= 2:
        return bytes([0x08 if a == 2 else 0x04]) + bytes(FORM_SIZE - 1)
    if a == b:
        t, g, a2, b0, sign = 0, 0, a, 0, False
    else:
        sign = b < 0
        _, co1, _, _ = xgcd_partial(a, -b if sign else b, math.isqrt(a))
        t = -co1
        g = math.gcd(a, t)
        if g == 1:
            a2, b0 = a, 0
        else:
            a2, t = a // g, t // g
            b0 = abs(b) // a2  # truncating division of b by a', sign restored below
            b0 = -b0 if b < 0 else b0
            if sign:
                b0 = -b0
    d_bits = (d_bits + 31) & ~31
    g_size = (max(1, g.bit_length()) + 7) // 8 - 1
    out = bytes([(1 if sign else 0) | ((1 if t < 0 else 0) << 1), g_size])
    out += _le(a2, d_bits // 16 - g_size) + _le(t, d_bits // 32 - g_size)
    out += _le(g, g_size + 1) + _le(b0, g_size + 1)
    return out + bytes(FORM_SIZE - len(out))


def challenge_prime(y_bytes, x_bytes=GENERATOR_BQFC):
    return hash_prime(x_bytes + y_bytes, 264, [263])


# --- Class group arithmetic (textbook; for checking, not for speed) ---

def _xgcd(a, b):
    x0, x1, y0, y1 = 1, 0, 0, 1
    while b:
        q = a // b
        a, b = b, a - q * b
        x0, x1 = x1, x0 - q * x1
        y0, y1 = y1, y0 - q * y1
    return a, x0, y0


def reduce(a, b, c):
    def normal(a, b, c):
        r = (a - b) // (2 * a)
        return a, b + 2 * r * a, a * r * r + b * r + c
    a, b, c = normal(a, b, c)
    while a > c or (a == c and b < 0):
        a, b, c = normal(c, -b, a)
    return a, b, c


def compose(f1, f2, D):
    a1, b1, _ = f1
    a2, b2, _ = f2
    m = (b1 + b2) // 2
    g1, x1, y1 = _xgcd(a1, a2)
    g, x2, y2 = _xgcd(g1, m)
    e1, e2, e3 = x2 * x1, x2 * y1, y2
    a3 = a1 * a2 // (g * g)
    b3 = ((e1 * a1 * b2 + e2 * a2 * b1 + e3 * (b1 * b2 + D) // 2) // g) % (2 * a3)
    return reduce(a3, b3, (b3 * b3 - D) // (4 * a3))


def power(f, e, D):
    result, base = None, f
    while e:
        if e & 1:
            result = base if result is None else compose(result, base, D)
        base = compose(base, base, D)
        e >>= 1
    return result


def generator(D):
    return reduce(2, 1, (1 - D) // 8)


def verify(D, y, proof, iterations):
    """y and proof are reduced forms (a, b, c)."""
    ell = challenge_prime(bqfc_serialize(y[0], y[1]))
    r = pow(2, iterations, ell)
    return compose(power(proof, ell, D), power(generator(D), r, D), D) == y
