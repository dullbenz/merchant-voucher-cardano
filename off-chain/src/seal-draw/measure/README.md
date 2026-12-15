# Measuring verification steps

`steps-aiken.mjs` turns a real chiavdf proof (`off-chain/vdf/prove_v3.py`)
into the checkpoint schedule (`chain/steps.mjs`) and writes Aiken tests that
run each step through the real draw `check_step` and the verifier
`verifier.check`, in a transaction with the verifier's zero withdrawal. Their
reported memory and CPU are the per-step costs; every step must stay inside
the worker guard (`worker/worker.mjs` `GUARD`).

```sh
just -f on-chain/Justfile build
cd off-chain
node --import tsx src/seal-draw/measure/steps-aiken.mjs <root hex> <iterations> > ../on-chain/lib/seal_draw/steps.test.ak
cd ../on-chain && aiken check -m steps
```
