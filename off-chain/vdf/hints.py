"""Product and reduction witnesses for negative prime discriminants."""


def bezout(a, b):
    old, new = (a, 1, 0), (b, 0, 1)
    while new[0]:
        q = old[0] // new[0]
        old, new = new, tuple(x - q * y for x, y in zip(old, new))
    return old


def product(d, left, right):
    """Return the reduced product and (scale, raw_b, u, v)."""
    a1, b1 = left
    a2, b2 = right
    s = (b1 + b2) // 2
    delta, y1, _ = bezout(a2, a1)
    scale, x2, z = bezout(s, delta)
    c2 = (b2 * b2 - d) // (4 * a2)
    v1, v2 = a1 // scale, a2 // scale
    r = (-y1 * z * (b2 - s) - x2 * c2) % v1
    a, b = v1 * v2, b2 + 2 * v2 * r
    raw_b = b
    c = (b * b - d) // (4 * a)
    u, v, w, t = 1, 0, 0, 1
    while True:
        q = (a - b) // (2 * a)
        w, t = w + q * u, t + q * v
        c, b = c + q * (b + q * a), b + 2 * q * a
        if a < c or (a == c and b >= 0):
            return (a, b), (scale, raw_b, u, v)
        a, b, c = c, -b, a
        u, v, w, t = w, t, -u, -v
