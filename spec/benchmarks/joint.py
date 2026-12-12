"""Replay the joint VDF cost experiment in a temporary Aiken project."""

import json
import shutil
import subprocess
import sys
from math import ceil
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
EXPECTED = ROOT / "spec/vectors/vdf-joint.json"
sys.path.insert(0, str(ROOT / "off-chain/vdf"))

from budget_candidates import canonical_vector, power_tests
from checkpoint_tests import ELL, VECTOR, form, integer_bytes
from hints import product

AIKEN = "aiken v1.1.24+bacbeb3"
OP_LIMIT = 35
FACTOR_LIMIT = 1_048_575
CPU_LIMIT = 3_000_000_000


def operation(d, left, right):
    out, hint = product(d, left, right)
    certificate = "Certificate { scale: %d, raw_b: %d, u: %d, v: %d }" % hint
    encoded = f"Operation {{ output: {form(out)}, witness: {certificate} }}"
    # Three constructor wrappers. Aiken independently checks each list length.
    size = 12 + sum(map(integer_bytes, (*out, *hint)))
    return out, encoded, size


def table_rejections(arguments):
    changes = {
        "incorrect_table": "[Operation { ..first, output: Form { a: 1, b: 1 } }, ..rest]",
        "missing_table": "rest",
        "tampered_witness": (
            "[Operation { ..first, witness: Certificate { ..first.witness, "
            "v: first.witness.v + 1 } }, ..rest]"
        ),
    }
    for name, change in changes.items():
        head = "_" if name == "missing_table" else "first"
        yield f"""
test {name}() {{
  expect [{head}, ..rest] = ops_263()
  let changed = {change}
  exp_chunk({arguments}, changed) == None
}}"""


def exponent_tests(vector, ell):
    d = int(vector["discriminant"])
    proof = tuple(map(int, vector["proof_ab"]))
    x = (2, 1)
    r = pow(2, vector["T"], ell)
    both, entry, entry_bytes = operation(d, x, proof)
    bases = [None, x, proof, both]
    acc = (1, 1)
    bit = 263
    yield """use aiken/builtin
use lotbill2/classgroup.{Certificate, ExpState, Operation}
use lotbill2/encoding2.{Form}
use lotbill2/joint.{exp_chunk}"""
    while bit >= 0:
        start = acc
        top = bit
        ops = [entry]
        size = 2 + entry_bytes
        while bit >= 0:
            index = 2 * ((ell >> bit) & 1) + ((r >> bit) & 1)
            if len(ops) + (2 if index else 1) > OP_LIMIT:
                break
            factors = [acc]
            if index:
                factors.append(bases[index])
            for factor in factors:
                acc, op, length = operation(d, acc, factor)
                ops.append(op)
                size += length
            bit -= 1

        arguments = (
            f"{d}, {ell}, {r}, {form(x)}, {form(proof)}, "
            f"ExpState {{ acc: {form(start)}, bit: {top} }}, {top - bit}"
        )
        yield f"""
fn ops_{top}() -> List<Operation> {{ [{",".join(ops)}] }}
test step_{top}() {{
  exp_chunk({arguments}, ops_{top}()) == Some(ExpState {{ acc: {form(acc)}, bit: {bit} }})
}}
test bytes_{size}_{top}() {{
  builtin.length_of_bytearray(builtin.serialise_data(ops_{top}())) == {size}
}}"""
        if top == 263:
            yield from table_rejections(arguments)
    if acc != tuple(map(int, vector["y_ab"])):
        raise ValueError("Joint exponent disagrees with the expected output")


def search_tests(bits, prefix, hints):
    # Generate the same fixed-width hash expansion as budget_candidates.expand.
    blocks = [
        f'blake2b_256(append_bytearray(stem, #"{i:02x}"))'
        for i in range(ceil(bits / 256))
    ]
    blob = blocks[0]
    for block in blocks[1:]:
        blob = f"append_bytearray({blob}, {block})"
    extra_import = ""
    if bits == 264:
        blob = f"slice_bytearray(0, 33, {blob})"
        extra_import = ", slice_bytearray"
    top = 1 << (bits - 1)
    mask = 7 if bits == 1024 else 1
    yield f"""use aiken/builtin.{{append_bytearray, blake2b_256, integer_to_bytearray, bytearray_to_integer{extra_import}}}

fn candidate(prefix: ByteArray, i: Int) -> Int {{
  let stem = append_bytearray(prefix, integer_to_bytearray(True, 4, i))
  let h = bytearray_to_integer(True, {blob})
  h % {top} - h % {mask + 1} + {top + mask}
}}"""
    yield """
// Negative hints check the exact input of a separate modular-power test.
fn check(prefix: ByteArray, i: Int, hints: List<Int>) -> Bool {
  when hints is {
    [] -> True
    [hint, ..rest] -> {
      let n = candidate(prefix, i)
      let ok = if hint < 0 { n == -hint } else { hint > 1 && hint < n && n % hint == 0 }
      ok && check(prefix, i + 1, rest)
    }
  }
}"""
    for start in range(0, len(hints), 20):
        batch = hints[start:start + 20]
        yield f'test derive_{start}() {{ check(#"{prefix.hex()}", {start}, {batch}) }}'


def check(project, vector, ell, rounds, searches):
    # Discard generated source with the temporary project. Keep the checkout's
    # acceptance reports and manifest independent of these benchmark tests.
    source = ROOT / "on-chain"
    shutil.copytree(source, project, ignore=shutil.ignore_patterns("build", "plutus.json"))
    if (source / "build/packages").exists():
        shutil.copytree(source / "build/packages", project / "build/packages")
    lib = project / "lib/lotbill2"
    shutil.copyfile(Path(__file__).with_suffix(".ak"), lib / "joint.ak")
    for name, case, challenge in [("chia", VECTOR, ELL), ("root", vector, ell)]:
        tests = exponent_tests(case, challenge)
        (lib / f"joint_{name}.ak").write_text("\n".join(tests))
    for bits, (prefix, hints) in searches.items():
        tests = search_tests(bits, prefix, hints)
        (lib / f"search{bits}.ak").write_text("\n".join(tests))
    (lib / "modpow.ak").write_text(power_tests(rounds))

    run = subprocess.run(["just", "test"], cwd=project, capture_output=True, text=True)
    if run.returncode:
        sys.exit(run.stdout + run.stderr)
    report = json.loads((project / "build/check.json").read_text())
    print(run.stdout.strip(), file=sys.stderr)
    return {
        module["name"]: {t["title"]: t["execution_units"] for t in module["tests"]}
        for module in report["modules"]
    }


def exponent_cost(tests):
    steps = [units for name, units in tests.items() if name.startswith("step_")]
    sizes = [int(name.split("_")[1]) for name in tests if name.startswith("bytes_")]
    if len(steps) != len(sizes) or len(tests) != 2 * len(steps) + 3:
        raise ValueError("Missing checkpoint or rejection tests")
    return {
        "checkpoints": len(steps),
        "peak_cpu": max(u["cpu"] for u in steps),
        "peak_memory": max(u["mem"] for u in steps),
        "peak_witness_bytes": max(sizes),
        "total_witness_bytes": sum(sizes),
    }


def measure():
    version = subprocess.check_output(["aiken", "--version"], text=True).strip()
    if version != AIKEN:
        sys.exit(f"Expected {AIKEN}, found {version}")
    rounds = []
    searches = {}
    vector, ell, _ = canonical_vector(bytes(32), 1024, FACTOR_LIMIT, rounds, searches)
    with TemporaryDirectory() as work:
        modules = check(Path(work) / "on-chain", vector, ell, rounds, searches)
    result = {
        "compiler": version,
        "operation_limit": OP_LIMIT,
        "factor_limit": FACTOR_LIMIT,
        "chia": exponent_cost(modules["lotbill2/joint_chia"]),
        "zero_root": exponent_cost(modules["lotbill2/joint_root"]),
    }
    powers = modules["lotbill2/modpow"]
    prime_cpu = 0
    separate_steps = 0
    for bits, (_, hints) in searches.items():
        search = modules[f"lotbill2/search{bits}"]
        cpu = sum(u["cpu"] for u in search.values())
        costs = [
            powers[f"modexp_{bits}_{i}"]["cpu"]
            for i, (width, _, _) in enumerate(rounds) if width == bits
        ]
        if len(costs) != 32 + sum(h < 0 for h in hints[:-1]):
            raise ValueError("Missing composite witness or selected-candidate rounds")
        result[f"prime_{bits}"] = {
            "earlier_factors": sum(h > 0 for h in hints[:-1]),
            "earlier_powers": len(costs) - 32,
            "derive_and_factor_cpu": cpu,
            "earlier_power_cpu": sum(costs[:-32]),
            "selected_32_power_cpu": sum(costs[-32:]),
        }
        phase_cpu = cpu + sum(costs)
        prime_cpu += phase_cpu
        separate_steps += ceil(phase_cpu / CPU_LIMIT)
    prime_steps = ceil(prime_cpu / CPU_LIMIT)
    endpoints_and_exponent = 1 + result["zero_root"]["checkpoints"] + 1
    result["projection"] = {
        "prime_cpu": prime_cpu,
        "pooled_prime_steps": prime_steps,
        "through_settle": endpoints_and_exponent + prime_steps,
        "through_settle_separate_phases": endpoints_and_exponent + separate_steps,
    }
    return result


if __name__ == "__main__":
    measured = measure()
    print(json.dumps(measured, indent=2))
    if measured != json.loads(EXPECTED.read_text()):
        sys.exit(f"Measurements differ from {EXPECTED.name}")
