//// Handler tests for SealDraw V2 (lib/seal_draw/v2.ak). Each negative case
//// changes one thing in a passing transaction. Transitions other than Create
//// are the pilot's own functions; here they are exercised past the pilot's
//// eight-ticket limit and at the receipt encoding's bounds.

use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use lotbill/fixtures.{from, key_address, range, ref}
use protocol_settings.{Params, ProtocolSettings}
use seal_draw/draw.{
  Claim, Claimed, Config, Create, FactoryState, Fill, Node, Open, Order, Pot,
  Refund, Settled, Terms, factory_token, preset_terms,
}
use seal_draw/encoding.{
  acc0, draw_id_of, fill_acc, node_name, receipt_index, receipt_name,
}
use seal_draw/v2.{
  FactoryV2, bootstrap, max_tickets, mint_handler, preset, terms_v2,
}

const p = #"acacacacacacacacacacacacacacacacacacacacacacacacacacacac"

const fac = #"fbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfbfb"

/// The pilot's factory hash, for cross-deployment cases.
const v1_fac = #"fafafafafafafafafafafafafafafafafafafafafafafafafafafafa"

const settings_policy = #"5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d"

const v1_settings_policy =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

const settings_name = #"73657474696e6773"

const magic = 1

const first = 1_800_000_000_000

const creator_key = #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const owner_key = #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const holder_key = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const other_key = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

fn cfg() -> Config {
  Config { factory: fac, settings_policy, settings_name, magic }
}

fn ok(action, tx: Transaction) -> Bool {
  mint_handler(cfg(), action, p, tx)
}

fn script() -> Address {
  Address { payment_credential: Script(p), stake_credential: None }
}

fn input(r: OutputReference, o: Output) -> Input {
  Input { output_reference: r, output: o }
}

fn pay(to: Address, lovelace: Int) -> Output {
  Output {
    address: to,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn at_script(lovelace: Int, name: ByteArray, datum: Data) -> Output {
  Output {
    address: script(),
    value: assets.from_lovelace(lovelace) |> assets.add(p, name, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn fee() -> Input {
  input(ref(5, 0), pay(key_address(other_key), 50_000_000))
}

fn seed_ref() -> OutputReference {
  ref(1, 0)
}

fn draw() -> ByteArray {
  draw_id_of(seed_ref())
}

fn terms_cap(cap: Int) -> Terms {
  terms_v2(draw(), key_address(creator_key), first + 900_000, cap)
}

/// Default: no creator cap, only the encoding bound.
fn terms() -> Terms {
  terms_cap(max_tickets)
}

// ---------- Settings and factory ----------

fn settings_in(policy: ByteArray, paused: Bool) -> Input {
  input(
    ref(8, 0),
    Output {
      address: Address {
        payment_credential: Script(policy),
        stake_credential: None,
      },
      value: assets.from_lovelace(5_000_000)
        |> assets.add(policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum {
          current: ProtocolSettings {
            params: Params {
              pause_new_draws: paused,
              min_sale_ms: 60_000,
              max_sale_ms: 2_592_000_000,
              min_ticket_price: 2_000_000,
            },
          },
          next: None,
          next_apply: None,
        },
      ),
      reference_script: None,
    },
  )
}

fn factory_at(hash: ByteArray, datum: Data) -> Output {
  Output {
    address: Address { payment_credential: Script(hash), stake_credential: None },
    value: assets.from_lovelace(2_000_000) |> assets.add(hash, factory_token, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn factory_out() -> Output {
  factory_at(fac, FactoryV2 { draw_policy: p, preset })
}

fn factory_ref() -> OutputReference {
  ref(7, 0)
}

// ---------- Factory bootstrap ----------

fn boot_ref() -> OutputReference {
  ref(6, 0)
}

fn boot_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(boot_ref(), pay(key_address(other_key), 10_000_000))],
    outputs: [factory_out(), pay(key_address(other_key), 7_000_000)],
    mint: assets.from_asset(fac, factory_token, 1),
    validity_range: range(first, first + 180_000),
  }
}

test v2_factory_bootstrap_ok() {
  bootstrap(boot_ref(), fac, boot_tx())
}

test v2_factory_bootstrap_without_its_input() fail {
  bootstrap(boot_ref(), fac, Transaction { ..boot_tx(), inputs: [fee()] })
}

test v2_factory_bootstrap_two_tokens() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction { ..boot_tx(), mint: assets.from_asset(fac, factory_token, 2) },
  )
}

test v2_factory_bootstrap_preset_one() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [factory_at(fac, FactoryV2 { draw_policy: p, preset: 1 })],
    },
  )
}

test v2_factory_bootstrap_pilot_datum_with_counter() fail {
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [
        factory_at(
          fac,
          FactoryState {
            draw_policy: p,
            preset: 2,
            remaining: 8,
            admissions_end: first + 604_800_000,
          },
        ),
      ],
    },
  )
}

test v2_factory_bootstrap_token_elsewhere() fail {
  let o = factory_out()
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [Output { ..o, address: key_address(other_key) }],
    },
  )
}

test v2_factory_bootstrap_extra_asset() fail {
  let o = factory_out()
  bootstrap(
    boot_ref(),
    fac,
    Transaction {
      ..boot_tx(),
      outputs: [Output { ..o, value: assets.add(o.value, #"0101", #"", 1) }],
    },
  )
}

// ---------- Create: factory referenced, never spent ----------

fn pot_out(t: Terms) -> Output {
  at_script(11_000_000, draw(), Pot { terms: t, status: Open, node_live: True })
}

fn node0(t: Terms) -> Node {
  Node {
    terms: t,
    sold: 0,
    refunded: 0,
    acc: acc0(magic, p, draw()),
    contributions: 0,
    frozen: None,
  }
}

fn create_tx_at(t: Terms, lo: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(seed_ref(), pay(key_address(creator_key), 30_000_000))],
    reference_inputs: [
      input(factory_ref(), factory_out()),
      settings_in(settings_policy, False),
    ],
    outputs: [
      pot_out(t),
      at_script(3_000_000, node_name(draw()), node0(t)),
      pay(key_address(creator_key), 15_000_000),
    ],
    mint: assets.from_asset(p, draw(), 1) |> assets.add(p, node_name(draw()), 1),
    extra_signatories: [creator_key],
    validity_range: range(lo, lo + 180_000),
  }
}

fn create_tx(t: Terms) -> Transaction {
  create_tx_at(t, first)
}

test v2_create_default_no_creator_cap() {
  ok(Create(terms(), seed_ref(), factory_ref()), create_tx(terms()))
}

test v2_create_creator_cap_one() {
  ok(Create(terms_cap(1), seed_ref(), factory_ref()), create_tx(terms_cap(1)))
}

test v2_create_creator_cap_nine() {
  ok(Create(terms_cap(9), seed_ref(), factory_ref()), create_tx(terms_cap(9)))
}

test v2_create_cap_zero() fail {
  ok(Create(terms_cap(0), seed_ref(), factory_ref()), create_tx(terms_cap(0)))
}

test v2_create_cap_negative() fail {
  ok(Create(terms_cap(-1), seed_ref(), factory_ref()), create_tx(terms_cap(-1)))
}

test v2_create_cap_past_encoding() fail {
  let t = terms_cap(max_tickets + 1)
  ok(Create(t, seed_ref(), factory_ref()), create_tx(t))
}

/// No admission expiry: a Create a year after bootstrap is admitted.
test v2_create_a_year_later() {
  let lo = first + 31_536_000_000
  let t = terms_v2(draw(), key_address(creator_key), lo + 900_000, max_tickets)
  ok(Create(t, seed_ref(), factory_ref()), create_tx_at(t, lo))
}

/// The factory is not consumed, so any number of creations can reference it.
/// Here the same factory out-ref admits a second draw from another seed.
test v2_create_same_factory_other_seed() {
  let r2 = ref(2, 3)
  let d2 = draw_id_of(r2)
  let t2 = terms_v2(d2, key_address(creator_key), first + 900_000, 12)
  let node2 =
    Node {
      terms: t2,
      sold: 0,
      refunded: 0,
      acc: acc0(magic, p, d2),
      contributions: 0,
      frozen: None,
    }
  let tx =
    Transaction {
      ..create_tx(terms()),
      inputs: [input(r2, pay(key_address(creator_key), 30_000_000))],
      outputs: [
        Output {
          ..pot_out(t2),
          value: assets.from_lovelace(11_000_000) |> assets.add(p, d2, 1),
          datum: InlineDatum(Pot { terms: t2, status: Open, node_live: True }),
        },
        at_script(3_000_000, node_name(d2), node2),
      ],
      mint: assets.from_asset(p, d2, 1) |> assets.add(p, node_name(d2), 1),
    }
  ok(Create(t2, r2, factory_ref()), tx)
}

test v2_create_factory_spent_instead() fail {
  let tx = create_tx(terms())
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction {
      ..tx,
      inputs: [input(factory_ref(), factory_out()), ..tx.inputs],
      reference_inputs: [settings_in(settings_policy, False)],
    },
  )
}

test v2_create_without_factory() fail {
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction {
      ..create_tx(terms()),
      reference_inputs: [settings_in(settings_policy, False)],
    },
  )
}

test v2_create_pilot_factory() fail {
  let pilot =
    factory_at(
      v1_fac,
      FactoryState {
        draw_policy: p,
        preset: 1,
        remaining: 8,
        admissions_end: first + 604_800_000,
      },
    )
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction {
      ..create_tx(terms()),
      reference_inputs: [
        input(factory_ref(), pilot),
        settings_in(settings_policy, False),
      ],
    },
  )
}

test v2_create_factory_without_token() fail {
  let o = factory_out()
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction {
      ..create_tx(terms()),
      reference_inputs: [
        input(factory_ref(), Output { ..o, value: assets.from_lovelace(2_000_000) }),
        settings_in(settings_policy, False),
      ],
    },
  )
}

test v2_create_factory_for_another_policy() fail {
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction {
      ..create_tx(terms()),
      reference_inputs: [
        input(factory_ref(), factory_at(fac, FactoryV2 { draw_policy: #"01", preset })),
        settings_in(settings_policy, False),
      ],
    },
  )
}

test v2_create_paused() fail {
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction {
      ..create_tx(terms()),
      reference_inputs: [
        input(factory_ref(), factory_out()),
        settings_in(settings_policy, True),
      ],
    },
  )
}

test v2_create_pilot_settings() fail {
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction {
      ..create_tx(terms()),
      reference_inputs: [
        input(factory_ref(), factory_out()),
        settings_in(v1_settings_policy, False),
      ],
    },
  )
}

test v2_create_pilot_preset_terms() fail {
  let t = preset_terms(draw(), key_address(creator_key), first + 900_000)
  ok(Create(t, seed_ref(), factory_ref()), create_tx(t))
}

test v2_create_other_price() fail {
  let t = Terms { ..terms(), price: 4_000_000 }
  ok(Create(t, seed_ref(), factory_ref()), create_tx(t))
}

test v2_create_not_signed() fail {
  ok(
    Create(terms(), seed_ref(), factory_ref()),
    Transaction { ..create_tx(terms()), extra_signatories: [] },
  )
}

// ---------- Fill past eight and at the encoding bound ----------

fn order_ref() -> OutputReference {
  ref(10, 2)
}

fn node_ref() -> OutputReference {
  ref(3, 1)
}

fn node_at(t: Terms, sold: Int) -> Node {
  Node { ..node0(t), sold, acc: #"aa" }
}

fn node_out(n: Node) -> Output {
  at_script(
    3_000_000 + ( n.sold - n.refunded ) * 5_000_000,
    node_name(draw()),
    n,
  )
}

fn fill_tx(n: Node) -> Transaction {
  let name = receipt_name(draw(), n.sold)
  let o =
    Order {
      draw_id: draw(),
      owner: key_address(owner_key),
      holder: key_address(holder_key),
    }
  Transaction {
    ..placeholder,
    inputs: [
      input(node_ref(), node_out(n)),
      input(
        order_ref(),
        Output {
          address: script(),
          value: assets.from_lovelace(8_000_000),
          datum: InlineDatum(o),
          reference_script: None,
        },
      ),
      fee(),
    ],
    outputs: [
      node_out(
        Node { ..n, sold: n.sold + 1, acc: fill_acc(n.acc, name, order_ref()) },
      ),
      Output {
        address: key_address(holder_key),
        value: assets.from_lovelace(3_000_000) |> assets.add(p, name, 1),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    mint: assets.from_asset(p, name, 1),
    validity_range: range(first + 60_000, first + 900_000),
  }
}

test v2_fill_ninth_ticket() {
  ok(Fill(node_ref(), order_ref()), fill_tx(node_at(terms(), 8)))
}

test v2_fill_thousandth_ticket() {
  ok(Fill(node_ref(), order_ref()), fill_tx(node_at(terms(), 999)))
}

/// Zero-based edge: the last representable index is 2^24 - 1.
test v2_fill_last_encodable_ticket() {
  ok(Fill(node_ref(), order_ref()), fill_tx(node_at(terms(), max_tickets - 1)))
}

test v2_fill_past_encoding() fail {
  ok(Fill(node_ref(), order_ref()), fill_tx(node_at(terms(), max_tickets)))
}

test v2_fill_at_creator_cap() fail {
  ok(Fill(node_ref(), order_ref()), fill_tx(node_at(terms_cap(9), 9)))
}

test v2_fill_last_under_creator_cap() {
  ok(Fill(node_ref(), order_ref()), fill_tx(node_at(terms_cap(9), 8)))
}

test v2_receipt_index_round_trip() {
  [0, 7, 8, 255, 256, 65_535, 65_536, max_tickets - 1]
    |> list_all(fn(i) { receipt_index(draw(), receipt_name(draw(), i)) == Some(i) })
}

test v2_receipt_name_overflow() fail {
  bytearray.length(receipt_name(draw(), max_tickets)) == 32
}

fn list_all(xs: List<Int>, f: fn(Int) -> Bool) -> Bool {
  when xs is {
    [] -> True
    [x, ..rest] -> f(x) && list_all(rest, f)
  }
}

/// Value bound: the largest node a draw can reach fits one output.
test v2_node_value_bound() {
  3_000_000 + max_tickets * 5_000_000 < 18_446_744_073_709_551_615
}

// ---------- Exits past eight: winner payout and refund ----------

fn pot_ref() -> OutputReference {
  ref(2, 0)
}

fn receipt_ref() -> OutputReference {
  ref(11, 1)
}

fn receipt_at(owner: ByteArray, index: Int) -> Output {
  Output {
    address: key_address(owner),
    value: assets.from_lovelace(3_000_000)
      |> assets.add(p, receipt_name(draw(), index), 1),
    datum: NoDatum,
    reference_script: None,
  }
}

/// Twelve tickets, winner index 11, node swept.
fn settled12() -> Pot {
  Pot {
    terms: terms(),
    status: Settled { winner: 11, total: 12, root: #"00", y: #"00" },
    node_live: False,
  }
}

fn claim_tx(paid: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(pot_ref(), at_script(71_000_000, draw(), settled12())),
      input(receipt_ref(), receipt_at(holder_key, 11)),
    ],
    outputs: [
      at_script(
        8_000_000,
        draw(),
        Pot {
          ..settled12(),
          status: Claimed { holder: key_address(holder_key), total: 12 },
        },
      ),
      pay(key_address(holder_key), paid),
    ],
    mint: assets.from_asset(p, receipt_name(draw(), 11), -1),
    extra_signatories: [holder_key],
  }
}

test v2_claim_winner_index_eleven() {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), 11)),
    claim_tx(63_000_000),
  )
}

test v2_claim_winner_paid_short() fail {
  ok(
    Claim(pot_ref(), receipt_ref(), receipt_name(draw(), 11)),
    claim_tx(62_999_999),
  )
}

test v2_refund_index_ten() {
  let n = node_at(terms(), 12)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        input(node_ref(), node_out(n)),
        input(receipt_ref(), receipt_at(holder_key, 10)),
      ],
      reference_inputs: [
        input(
          pot_ref(),
          at_script(
            11_000_000,
            draw(),
            Pot { terms: terms(), status: Open, node_live: True },
          ),
        ),
      ],
      outputs: [
        node_out(Node { ..n, refunded: 1 }),
        pay(key_address(holder_key), 5_000_000),
      ],
      mint: assets.from_asset(p, receipt_name(draw(), 10), -1),
      extra_signatories: [holder_key],
      validity_range: from(terms().refund_at),
    }
  ok(Refund(node_ref(), receipt_ref(), receipt_name(draw(), 10)), tx)
}
