//// Constants of the LotBill escrow (spec/lottery.md, "Constants").
//// The minimum-ADA floors come from measurement M1
//// (spec/vectors/min-ada.json, off-chain/scripts/measure-min-ada.mjs).

/// Shards per draw.
pub const shards_per_draw = 2

/// Fits the 3-byte quantity field of a receipt name.
pub const max_qty_per_order = 10_000

/// Fits the 4-byte start field of a receipt name.
pub const max_tickets_per_shard = 1_000_000

pub const min_ticket_price = 2_000_000

pub const max_ticket_price = 1_000_000_000_000

/// M1 receipt output (1.289 ADA) x 1.25, rounded up to 0.1 ADA.
pub const min_receipt_lovelace = 1_700_000

/// M1 sealed pot output (2.056 ADA) x 1.25, rounded up to 0.1 ADA.
pub const min_pot_deposit = 2_600_000

/// M1 shard output (2.056 ADA) x 1.25, rounded up to 0.1 ADA.
pub const min_shard_deposit = 2_600_000

pub const hard_min_sale_ms = 60_000

/// 30 days.
pub const hard_max_sale_ms = 2_592_000_000

/// close_time must be a whole second.
pub const close_align_ms = 1_000

/// Asset name lengths distinguish the three token classes.
pub const pot_name_length = 24

pub const shard_name_length = 25

pub const receipt_name_length = 32
