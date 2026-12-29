# DinkusKit Bundles

**Design proposal.** There is no installable plugin yet. The planned
`@dinkuskit/bundles` package is private at `0.0.0`.

Imagine a shop offering a box of six teas. A shopper picks three mint,
two ginger and one lemon. The store needs to price one box while keeping
track of all six items for stock, packing and refunds.

## What the plugin would do

- Let merchants set an exact count or a range, allow repeated variants
  and choose a fixed box price or per-item pricing.
- Record the shopper’s choices on the order so later changes to the offer
  leave the purchase intact.
- Ask the inventory provider to reserve all selected items together.
  Preserve the information needed for discounts, shipping, tax and refunds.

[Commerce](https://github.com/dinkuskit/commerce) would keep ownership of the cart,
order lines and checkout. The proposal also covers WooCommerce Mix and
Match imports and shared rules for EmDash admin, REST and MCP.
General product configurators and manufacturing kits are outside this scope.

[DinkusKit roadmap](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md) · MIT
