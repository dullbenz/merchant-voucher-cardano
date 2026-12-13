use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use lotbill/encoding.{draw_id_of}
use lotbill/fixtures.{key_address, range, ref}
use lotbill2/encoding2.{acc0, node_digest, node_name}
use lotbill2/settle.{Merged, Node, Terms, magic, reserve, settle_delay}
use lotbill4/seal.{Contribute, Merge, mix, spend, window_ms}

const p = #"abababababababababababababababababababababababababababab"

const close = 1_800_000_000_000

const end = close + window_ms

const nonce =
  #"101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f"

fn root() -> Node {
  let t = Terms(
    draw_id_of(ref(2, 0)),
    key_address(p),
    5_000_000,
    close,
    3_000_000,
    8_000_000,
    3_000_000,
    2_000_000,
    1024,
    settle_delay,
  )
  Node(t, 1, 1, 0, acc0(magic, p, t.draw_id, 1), False, None)
}

fn out(n: Node) -> Output {
  Output {
    address: Address { payment_credential: Script(p), stake_credential: None },
    value: assets.from_lovelace(
      reserve(n.terms, n.h, n.split) + n.sold * n.terms.price,
    )
      |> assets.add(p, node_name(n.terms.draw_id, n.h), 1),
    datum: InlineDatum(n),
    reference_script: None,
  }
}

fn transition(n: Node, next: Node, lo: Int, hi: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input(ref(1, 0), out(n))],
    outputs: [out(next)],
    validity_range: range(lo, hi),
  }
}

fn add(n: Node) -> Node {
  Node { ..n, acc: mix(n.acc, nonce) }
}

fn freeze(n: Node) -> Node {
  Node {
    ..n,
    merged: Some(Merged(0, 0, 1, node_digest(1, n.acc, n.sold, None, None))),
  }
}

fn accept(tx: Transaction) -> Bool {
  spend(Contribute(nonce), ref(1, 0), tx)
}

test contribution_chains_and_freezes() {
  let n = root()
  let m = add(n)
  let k = add(m)
  and {
    accept(transition(n, m, close, end)),
    accept(transition(m, k, end - 1, end)),
    spend(Merge, ref(1, 0), transition(k, freeze(k), end, end + 1000)),
    !spend(Merge, ref(1, 0), transition(k, freeze(n), end, end + 1000)),
    freeze(k).merged != freeze(n).merged,
    // No contribution is required.
    spend(Merge, ref(1, 0), transition(n, freeze(n), end, end + 1000)),
  }
}

test contribution_window() {
  let n = root()
  let m = add(n)
  and {
    !accept(transition(n, m, close - 1, end)),
    !accept(transition(n, m, close, end + 1)),
    !accept(transition(n, m, end, end + 1000)),
    !spend(Merge, ref(1, 0), transition(n, freeze(n), end - 1, end + 1000)),
    !accept(transition(freeze(n), add(freeze(n)), close, end)),
  }
}

test contribution_preserves_root() {
  let n = root()
  let m = add(n)
  let tx = transition(n, m, close, end)
  let leaf = Node { ..n, h: 2 }
  and {
    !accept(transition(n, n, close, end)),
    !accept(transition(n, Node { ..m, sold: 2 }, close, end)),
    !accept(transition(leaf, add(leaf), close, end)),
    !accept(
      Transaction {
        ..tx,
        outputs: [Output { ..out(m), value: assets.from_lovelace(1) }],
      },
    ),
    !spend(
      Contribute(#"11"),
      ref(1, 0),
      transition(n, Node { ..n, acc: mix(n.acc, #"11") }, close, end),
    ),
  }
}

test contribution_requires_token() fail {
  let n = root()
  let tx = transition(n, add(n), close, end)
  let fake = Output { ..out(n), value: assets.from_lovelace(9_000_000) }
  accept(Transaction { ..tx, inputs: [Input(ref(1, 0), fake)] })
}

test contribution_excludes_mint() fail {
  let n = root()
  let tx = transition(n, add(n), close, end)
  accept(Transaction { ..tx, mint: assets.from_asset(p, #"01", 1) })
}
