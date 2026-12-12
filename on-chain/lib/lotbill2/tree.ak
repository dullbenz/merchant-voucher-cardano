//// Piece E: tree arithmetic (spec/settle.md, sections 2, 5, 6.1, 6.2).
//// Pure functions; the contract calls only these signatures.

/// floor(log2 h) for h in [1, 1023].
pub fn level(h: Int) -> Int {
  todo @"piece E"
}

/// pool(l): deposits and split rewards held for the subtree below an unsplit node at level l.
pub fn pool(l: Int, node_deposit: Int, split_reward: Int) -> Int {
  todo @"piece E"
}

/// Exact lovelace of a node UTxO (section 5).
pub fn node_value(
  h: Int,
  split: Bool,
  sold: Int,
  refunded: Int,
  ticket_price: Int,
  node_deposit: Int,
  split_reward: Int,
) -> Int {
  todo @"piece E"
}

/// Value of each child created by splitting a node at level l.
pub fn child_value(l: Int, node_deposit: Int, split_reward: Int) -> Int {
  todo @"piece E"
}

/// One step of a winner path: (h, sold, merged.left) of a node on the path.
pub type PathNode {
  h: Int,
  sold: Int,
  left: Int,
}

/// Pre-order offset of the first ticket of node `target`, given the path
/// root -> target (inclusive, root first, each next node a child of the
/// previous). None if the path is malformed.
pub fn offset(path: List<PathNode>, target: Int) -> Option<Int> {
  todo @"piece E"
}
