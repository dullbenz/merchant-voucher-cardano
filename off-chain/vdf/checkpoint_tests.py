"""Emit Aiken checkpoint tests for the pinned seed-1, T=1024 Chia proof."""
import json
from pathlib import Path

from hints import product

ROOT = Path(__file__).resolve().parents[2]
VECTOR = json.loads((ROOT / "spec/vectors/vdf-spike.json").read_text())["known_answer"]["vectors"][0]
ELL = 15991185852153462263747279487605803651285727994055461966838294728615271819020733


def form(pair):
    return "Form { a: %d, b: %d }" % pair


def integer_bytes(value):
    value = value if value >= 0 else -1 - value
    for bound, size in [(24, 1), (256, 2), (65536, 3), (2**32, 5), (2**64, 9)]:
        if value < bound:
            return size
    n = (value.bit_length() + 7) // 8
    if n <= 64:
        return 1 + (1 if n < 24 else 2) + n
    chunks, tail = divmod(n, 64)
    return 3 + n + 2 * chunks + (0 if not tail else 1 if tail < 24 else 2)


def emit(vector=VECTOR, ell=ELL, bits=16):
    d = int(vector["discriminant"])
    proof = tuple(map(int, vector["proof_ab"]))
    x = (2, 1)
    r = pow(2, vector["T"], ell)
    acc = (1, 1)
    print("use aiken/builtin\nuse lotbill2/encoding2.{Form}")
    print("use lotbill2/classgroup.{Certificate, Operation, ExpState, exp_chunk}")
    for top in range(263, -1, -bits):
        start = acc
        bottom = max(-1, top - bits)
        ops = []
        size = 2
        for i in range(top, bottom, -1):
            factors = [acc]
            if ell >> i & 1:
                factors.append(proof)
            if r >> i & 1:
                factors.append(x)
            for factor in factors:
                acc, hint = product(d, acc, factor)
                cert = "Certificate { scale: %d, raw_b: %d, u: %d, v: %d }" % hint
                ops.append(f"Operation {{ output: {form(acc)}, witness: {cert} }}")
                size += 12 + sum(map(integer_bytes, (*acc, *hint)))
        ops_text = ",\n".join(ops)
        start_state = f"ExpState {{ bit: {top}, acc: {form(start)} }}"
        end_state = f"ExpState {{ bit: {bottom}, acc: {form(acc)} }}"
        print(f"fn ops_{top}() -> List<Operation> {{ [{ops_text}] }}")
        print(f"test encoded_{top}_{size}() {{ builtin.length_of_bytearray(builtin.serialise_data(ops_{top}())) == {size} }}")
        print(f"test checkpoint_{top}() {{ exp_chunk({d},{ell},{r},{form(x)},{form(proof)},{start_state},{top-bottom},ops_{top}()) == Some({end_state}) }}")
    assert acc == tuple(map(int, vector["y_ab"]))


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bits", type=int, choices=range(1, 265), default=16)
    parser.add_argument("--canonical", action="store_true")
    args = parser.parse_args()
    if args.canonical:
        from budget_candidates import canonical_vector
        vector, ell, _ = canonical_vector(bytes(32), 1024)
        emit(vector, ell, args.bits)
    else:
        emit(bits=args.bits)
