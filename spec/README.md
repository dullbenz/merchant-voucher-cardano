# Protocol specification

These Markdown files describe the SealDraw protocols, the rules the
validators enforce and the assumptions behind the test results.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `sealdraw-v3.md`). Add new ones next
  to it and list them below.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`sealdraw-v3.md`](sealdraw-v3.md): the SealDraw V3 protocol: scripts and
  parameters, creator-chosen terms, timing, the chiavdf proof and its
  on-chain verification, every transaction, and the deployment procedure.
- [`seal-draw-api-v1.md`](seal-draw-api-v1.md): the browser API the
  participant service serves.
- [`randomness.md`](randomness.md): the no-oracle randomness research behind
  the design, its gates and evidence classes.
- [`vectors/`](vectors/): shared test vectors (`seal-draw-api-v1.json` for the
  browser and the service).
- [`benchmarks/`](benchmarks/): the sustained chiavdf timing run cited in
  `docs/vdf-timing.md`.
