import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  COMMERCE_SDK_PACKAGE,
  COMMERCE_SDK_RANGE,
  MultipackMathError,
  multipackAvailability,
  quoteMultipack,
  type AllocatedComponent,
  type MultipackComponent,
  type MultipackMathCode,
  type MultipackQuote,
  type MultipackQuoteInput,
} from "../src/index.ts";

function component(
  lineId: string,
  sku: string,
  quantity: number,
  referenceUnitMinor: string,
  taxClass?: string,
): MultipackComponent {
  if (taxClass === undefined) return { lineId, sku, quantity, referenceUnitMinor };
  return { lineId, sku, quantity, referenceUnitMinor, taxClass };
}

function quoteInput(
  components: readonly MultipackComponent[],
  overrides: {
    readonly parentUnitMinor?: string;
    readonly parentQuantity?: number;
    readonly count?: number;
  } = {},
): MultipackQuoteInput {
  const count =
    overrides.count ?? components.reduce((sum, line) => sum + line.quantity, 0);
  return {
    definition: {
      definitionId: "def-pack",
      pricing: { mode: "fixed", parentUnitMinor: overrides.parentUnitMinor ?? "100" },
      selection: { kind: "exact", count },
    },
    components,
    parentQuantity: overrides.parentQuantity ?? 1,
  };
}

function allocated(quote: MultipackQuote): string[] {
  return quote.components.map((line) => line.allocatedMinor);
}

function sum(values: readonly string[]): bigint {
  return values.reduce((total, value) => total + BigInt(value), 0n);
}

function code(expected: MultipackMathCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof MultipackMathError);
    assert.equal(error.code, expected);
    return true;
  };
}

test("fixed largest-remainder allocations sum to the parent charge", () => {
  const equal = quoteMultipack(
    quoteInput([
      component("a", "sku-a", 1, "500"),
      component("b", "sku-b", 1, "500"),
      component("c", "sku-c", 1, "500"),
    ]),
  );
  assert.deepEqual(allocated(equal), ["34", "33", "33"]);
  assert.equal(sum(allocated(equal)), 100n);
  assert.equal(equal.commercialChargeMinor, "100");
  assert.equal(equal.chargeComposition, "parent-only");
  assert.equal(equal.componentAllocatedMinorSum, equal.commercialChargeMinor);
  assert.equal(equal.childDiscountMinor, "0");

  const weighted = quoteMultipack(
    quoteInput(
      [
        component("a", "sku-a", 1, "1"),
        component("b", "sku-b", 1, "2"),
        component("c", "sku-c", 1, "3"),
      ],
      { parentUnitMinor: "100" },
    ),
  );
  assert.deepEqual(allocated(weighted), ["17", "33", "50"]);
  assert.equal(sum(allocated(weighted)), 100n);
});

test("parent quantity allocates the group charge once", () => {
  const quote = quoteMultipack(
    quoteInput(
      [
        component("a", "sku-a", 1, "100"),
        component("b", "sku-b", 1, "100"),
        component("c", "sku-c", 1, "100"),
      ],
      { parentUnitMinor: "10", parentQuantity: 2 },
    ),
  );
  assert.deepEqual(allocated(quote), ["7", "7", "6"]);
  assert.equal(quote.commercialChargeMinor, "20");
  assert.deepEqual(
    quote.components.map((line) => line.totalQuantity),
    [2, 2, 2],
  );
});

test("repeated SKUs keep separate economic lines", () => {
  const quote = quoteMultipack(
    quoteInput([
      component("first", "sku-a", 1, "100"),
      component("second", "sku-a", 1, "300"),
    ], { count: 2, parentUnitMinor: "100" }),
  );
  assert.deepEqual(
    quote.components.map((line) => [line.lineId, line.sku, line.allocatedMinor]),
    [
      ["first", "sku-a", "25"],
      ["second", "sku-a", "75"],
    ],
  );
  assert.equal(sum(allocated(quote)), 100n);
});

test("zero reference prices still receive the parent charge by quantity", () => {
  const fallback = quoteMultipack(
    quoteInput([
      component("light", "sku-a", 1, "0"),
      component("heavy", "sku-b", 3, "0"),
    ], { count: 4, parentUnitMinor: "100" }),
  );
  assert.deepEqual(allocated(fallback), ["25", "75"]);

  const pricedSibling = quoteMultipack(
    quoteInput([
      component("free", "sku-a", 1, "0"),
      component("priced", "sku-b", 1, "100"),
    ], { parentUnitMinor: "100" }),
  );
  assert.deepEqual(allocated(pricedSibling), ["0", "100"]);

  const freePack = quoteMultipack(
    quoteInput([component("only", "sku-a", 1, "0")], { parentUnitMinor: "0" }),
  );
  assert.deepEqual(allocated(freePack), ["0"]);
  assert.equal(freePack.commercialChargeMinor, "0");
});

test("zero, fractional, duplicate, and overflowing quantities fail closed", () => {
  const lines = [component("a", "sku-a", 1, "100")];
  assert.throws(
    () => quoteMultipack(quoteInput([component("a", "sku-a", 0, "100")], { count: 1 })),
    code("INVALID_QUANTITY"),
  );
  assert.throws(
    () => quoteMultipack(quoteInput(lines, { parentQuantity: 0 })),
    code("INVALID_QUANTITY"),
  );
  assert.throws(
    () => quoteMultipack(quoteInput([component("a", "sku-a", 1.5, "100")], { count: 1 })),
    code("INVALID_QUANTITY"),
  );
  assert.throws(
    () =>
      multipackAvailability({
        components: [{ lineId: "a", sku: "sku-a", quantity: -1 }],
        parentQuantity: 1,
        stock: [{ sku: "sku-a", available: 5 }],
      }),
    code("INVALID_QUANTITY"),
  );
  assert.throws(
    () =>
      quoteMultipack(
        quoteInput([
          component("same", "sku-a", 1, "100"),
          component("same", "sku-b", 1, "100"),
        ]),
      ),
    code("DUPLICATE_LINE"),
  );
  assert.throws(
    () => quoteMultipack(quoteInput([component("a", "sku-a", Number.MAX_SAFE_INTEGER, "100")], {
      parentQuantity: 2,
      count: Number.MAX_SAFE_INTEGER,
    })),
    code("QUANTITY_OVERFLOW"),
  );
  assert.throws(
    () => quoteMultipack(quoteInput(lines, { parentUnitMinor: "01" })),
    code("INVALID_MONEY"),
  );
  assert.throws(
    () => quoteMultipack(quoteInput([component("a", " sku-a", 1, "100")])),
    code("INVALID_SELECTION"),
  );
  assert.throws(
    () => quoteMultipack(quoteInput([], { count: 1 })),
    code("INVALID_SELECTION"),
  );
});

test("pack counts accept repeats and reject an empty or out-of-range selection", () => {
  const repeated = quoteMultipack(
    quoteInput([
      component("a", "sku-a", 2, "100"),
      component("b", "sku-a", 2, "100"),
    ], { count: 4, parentUnitMinor: "40" }),
  );
  assert.equal(repeated.components.length, 2);
  assert.equal(sum(allocated(repeated)), 40n);

  assert.throws(
    () => quoteMultipack(quoteInput([component("a", "sku-a", 1, "100")], { count: 4 })),
    code("INVALID_SELECTION"),
  );

  const ranged = quoteMultipack({
    definition: {
      definitionId: "def-range",
      pricing: { mode: "fixed", parentUnitMinor: "50" },
      selection: { kind: "range", min: 2, max: 4 },
    },
    components: [component("a", "sku-a", 2, "100")],
    parentQuantity: 1,
  });
  assert.equal(ranged.commercialChargeMinor, "50");
  assert.throws(
    () =>
      quoteMultipack({
        definition: {
          definitionId: "def-range",
          pricing: { mode: "fixed", parentUnitMinor: "50" },
          selection: { kind: "range", min: 2, max: 4 },
        },
        components: [component("a", "sku-a", 1, "100")],
        parentQuantity: 1,
      }),
    code("INVALID_SELECTION"),
  );
  assert.throws(
    () =>
      quoteMultipack({
        definition: {
          definitionId: "def-empty",
          pricing: { mode: "fixed", parentUnitMinor: "50" },
          selection: { kind: "exact", count: 0 },
        },
        components: [component("a", "sku-a", 1, "100")],
        parentQuantity: 1,
      }),
    code("INVALID_DEFINITION"),
  );
});

test("fixed mode fails closed on mixed tax classes", () => {
  assert.throws(
    () =>
      quoteMultipack(
        quoteInput([
          component("a", "sku-a", 1, "100", "standard"),
          component("b", "sku-b", 1, "100", "reduced"),
        ]),
      ),
    code("MIXED_TAX_CLASS"),
  );
  assert.throws(
    () =>
      quoteMultipack(
        quoteInput([
          component("a", "sku-a", 1, "100", "standard"),
          component("b", "sku-b", 1, "100"),
        ]),
      ),
    code("MIXED_TAX_CLASS"),
  );
  const uniform = quoteMultipack(
    quoteInput([
      component("a", "sku-a", 1, "100", "standard"),
      component("b", "sku-b", 1, "100", "standard"),
    ]),
  );
  assert.deepEqual(
    uniform.components.map((line) => line.taxClass),
    ["standard", "standard"],
  );

  const perItem = quoteMultipack({
    definition: {
      definitionId: "def-per-item",
      pricing: {
        mode: "per-item",
        parentBaseUnitMinor: "0",
        childDiscountBasisPoints: 0,
      },
      selection: { kind: "exact", count: 2 },
    },
    components: [
      component("a", "sku-a", 1, "100", "standard"),
      component("b", "sku-b", 1, "100", "reduced"),
    ],
    parentQuantity: 1,
  });
  assert.deepEqual(allocated(perItem), ["100", "100"]);
  assert.equal(perItem.chargeComposition, "parent-base-plus-children");
});

test("per-item discount uses half-up on the group, then largest remainder", () => {
  const pennies = quoteMultipack({
    definition: {
      definitionId: "def-pennies",
      pricing: {
        mode: "per-item",
        parentBaseUnitMinor: "0",
        childDiscountBasisPoints: 2500,
      },
      selection: { kind: "exact", count: 2 },
    },
    components: [
      component("a", "sku-a", 1, "1"),
      component("b", "sku-b", 1, "1"),
    ],
    parentQuantity: 1,
  });
  assert.equal(pennies.childDiscountMinor, "1");
  assert.deepEqual(allocated(pennies), ["0", "1"]);
  assert.equal(pennies.commercialChargeMinor, "1");

  const half = quoteMultipack({
    definition: {
      definitionId: "def-half",
      pricing: {
        mode: "per-item",
        parentBaseUnitMinor: "0",
        childDiscountBasisPoints: 5000,
      },
      selection: { kind: "exact", count: 3 },
    },
    components: [
      component("a", "sku-a", 1, "1"),
      component("b", "sku-b", 1, "1"),
      component("c", "sku-c", 1, "1"),
    ],
    parentQuantity: 1,
  });
  assert.equal(half.childDiscountMinor, "2");
  assert.deepEqual(allocated(half), ["0", "0", "1"]);
  assert.equal(sum(allocated(half)) + BigInt(half.childDiscountMinor), 3n);

  const withBase = quoteMultipack({
    definition: {
      definitionId: "def-base",
      pricing: {
        mode: "per-item",
        parentBaseUnitMinor: "50",
        childDiscountBasisPoints: 10000,
      },
      selection: { kind: "exact", count: 1 },
    },
    components: [component("a", "sku-a", 1, "100")],
    parentQuantity: 1,
  });
  assert.equal(withBase.parentBaseMinor, "50");
  assert.deepEqual(allocated(withBase), ["0"]);
  assert.equal(withBase.commercialChargeMinor, "50");
  assert.equal(
    BigInt(withBase.parentBaseMinor) + sum(allocated(withBase)),
    BigInt(withBase.commercialChargeMinor),
  );

  assert.throws(
    () =>
      quoteMultipack({
        definition: {
          definitionId: "def-bps",
          pricing: {
            mode: "per-item",
            parentBaseUnitMinor: "0",
            childDiscountBasisPoints: 10001,
          },
          selection: { kind: "exact", count: 1 },
        },
        components: [component("a", "sku-a", 1, "100")],
        parentQuantity: 1,
      }),
    code("INVALID_DEFINITION"),
  );
});

test("partial component stock does not count as a complete pack", () => {
  const partial = multipackAvailability({
    components: [
      { lineId: "a", sku: "sku-a", quantity: 2 },
      { lineId: "b", sku: "sku-b", quantity: 2 },
    ],
    parentQuantity: 1,
    stock: [
      { sku: "sku-a", available: 5 },
      { sku: "sku-b", available: 1 },
    ],
  });
  assert.equal(partial.availableParentQuantity, 0);
  assert.equal(partial.fulfillable, false);
  assert.deepEqual(
    partial.components.map((row) => [row.sku, row.completeParents, row.partialUnits, row.deficit]),
    [
      ["sku-a", 2, 1, 0],
      ["sku-b", 0, 1, 1],
    ],
  );

  const leftover = multipackAvailability({
    components: [{ lineId: "a", sku: "sku-a", quantity: 2 }],
    parentQuantity: 3,
    stock: [{ sku: "sku-a", available: 5 }],
  });
  assert.equal(leftover.availableParentQuantity, 2);
  assert.equal(leftover.fulfillable, false);
  assert.equal(leftover.components[0]?.partialUnits, 1);
  assert.equal(leftover.components[0]?.deficit, 1);
});

test("duplicate SKU demand is aggregated before the stock check", () => {
  const collapsed = multipackAvailability({
    components: [
      { lineId: "first", sku: "sku-a", quantity: 2 },
      { lineId: "second", sku: "sku-a", quantity: 2 },
    ],
    parentQuantity: 1,
    stock: [{ sku: "sku-a", available: 3 }],
  });
  assert.equal(collapsed.availableParentQuantity, 0);
  assert.equal(collapsed.fulfillable, false);
  assert.equal(collapsed.components.length, 1);
  assert.deepEqual(collapsed.components[0]?.lineIds, ["first", "second"]);
  assert.equal(collapsed.components[0]?.demandPerParent, 4);
  assert.equal(collapsed.components[0]?.partialUnits, 3);

  const scaled = multipackAvailability({
    components: [{ lineId: "a", sku: "sku-a", quantity: 1 }],
    parentQuantity: 3,
    stock: [{ sku: "sku-a", available: 2 }],
  });
  assert.equal(scaled.availableParentQuantity, 2);
  assert.equal(scaled.components[0]?.requiredUnits, 3);
  assert.equal(scaled.fulfillable, false);

  const distinct = multipackAvailability({
    components: [
      { lineId: "upper", sku: "SKU-A", quantity: 1 },
      { lineId: "lower", sku: "sku-a", quantity: 1 },
    ],
    parentQuantity: 1,
    stock: [
      { sku: "SKU-A", available: 1 },
      { sku: "sku-a", available: 1 },
    ],
  });
  assert.equal(distinct.components.length, 2);
  assert.equal(distinct.fulfillable, true);
});

test("stock facts fail closed when missing, duplicated, or negative", () => {
  const components = [{ lineId: "a", sku: "sku-a", quantity: 1 }];
  assert.throws(
    () => multipackAvailability({ components, parentQuantity: 1, stock: [] }),
    code("MISSING_STOCK_FACT"),
  );
  assert.throws(
    () =>
      multipackAvailability({
        components,
        parentQuantity: 1,
        stock: [
          { sku: "sku-a", available: 1 },
          { sku: "sku-a", available: 1 },
        ],
      }),
    code("INVALID_STOCK"),
  );
  assert.throws(
    () =>
      multipackAvailability({
        components,
        parentQuantity: 1,
        stock: [{ sku: "sku-a", available: -1 }],
      }),
    code("INVALID_STOCK"),
  );

  const stock = [{ sku: "sku-a", available: 4 }];
  const before = stock[0]?.available;
  const result = multipackAvailability({ components, parentQuantity: 2, stock });
  assert.equal(result.fulfillable, true);
  assert.equal(result.availableParentQuantity, 4);
  assert.equal(stock[0]?.available, before);
});

test("quotes are deterministic and reject in-place edits", () => {
  const input = quoteInput([
    component("a", "sku-a", 1, "100"),
    component("b", "sku-b", 1, "100"),
  ]);
  const first = quoteMultipack(input);
  assert.deepEqual(first, quoteMultipack(input));
  assert.throws(() => {
    (first.components as unknown as AllocatedComponent[]).push(first.components[0] as AllocatedComponent);
  });
});

test("documents the reserved commerce-sdk range", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    readonly private: boolean;
    readonly dinkuskit: {
      readonly commerceSdk: { readonly package: string; readonly range: string };
    };
  };
  assert.equal(manifest.private, true);
  assert.equal(manifest.dinkuskit.commerceSdk.package, COMMERCE_SDK_PACKAGE);
  assert.equal(manifest.dinkuskit.commerceSdk.range, COMMERCE_SDK_RANGE);
  assert.equal(COMMERCE_SDK_PACKAGE, "@dinkuskit/commerce-sdk");
  assert.equal(COMMERCE_SDK_RANGE, "0.0.0");
});
