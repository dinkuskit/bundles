/**
 * Mix-and-match price allocation and complete-pack availability.
 *
 * Money is USD integer minor units, matching the unpublished
 * `@dinkuskit/commerce-sdk` `0.0.0` kernel contract. This module does not
 * import that package, write stock, or apply promotions.
 *
 * Fixed mode charges the parent price once and splits that same charge across
 * child lines. Per-item mode charges the parent base plus discounted child
 * lines. Child rows keep their own line identity when a SKU repeats.
 * Availability sums duplicate SKU demand, then counts only complete parents.
 */

export const COMMERCE_SDK_PACKAGE = "@dinkuskit/commerce-sdk";
export const COMMERCE_SDK_RANGE = "0.0.0";

const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);
const MINOR_PATTERN = /^(0|[1-9][0-9]*)$/;

export type MultipackMathCode =
  | "INVALID_DEFINITION"
  | "INVALID_SELECTION"
  | "INVALID_QUANTITY"
  | "INVALID_MONEY"
  | "INVALID_STOCK"
  | "DUPLICATE_LINE"
  | "QUANTITY_OVERFLOW"
  | "MONEY_OVERFLOW"
  | "MIXED_TAX_CLASS"
  | "MISSING_STOCK_FACT";

export class MultipackMathError extends Error {
  readonly code: MultipackMathCode;

  constructor(code: MultipackMathCode, message: string) {
    super(message);
    this.name = "MultipackMathError";
    this.code = code;
  }
}

export type MultipackSelection =
  | { readonly kind: "exact"; readonly count: number }
  | { readonly kind: "range"; readonly min: number; readonly max: number };

export type MultipackPricing =
  | { readonly mode: "fixed"; readonly parentUnitMinor: string }
  | {
      readonly mode: "per-item";
      readonly parentBaseUnitMinor: string;
      readonly childDiscountBasisPoints: number;
    };

export interface MultipackDefinition {
  readonly definitionId: string;
  readonly pricing: MultipackPricing;
  readonly selection: MultipackSelection;
}

export interface MultipackComponent {
  readonly lineId: string;
  readonly sku: string;
  readonly quantity: number;
  readonly referenceUnitMinor: string;
  readonly taxClass?: string;
}

export interface MultipackQuoteInput {
  readonly definition: MultipackDefinition;
  readonly components: readonly MultipackComponent[];
  readonly parentQuantity: number;
}

export interface AllocatedComponent {
  readonly lineId: string;
  readonly sku: string;
  readonly quantityPerParent: number;
  readonly totalQuantity: number;
  readonly referenceUnitMinor: string;
  readonly referenceSubtotalMinor: string;
  readonly allocatedMinor: string;
  readonly taxClass: string | null;
}

/**
 * `parent-only`: component allocations split `commercialChargeMinor`.
 * `parent-base-plus-children`: `parentBaseMinor` plus component allocations
 * equals `commercialChargeMinor`.
 */
export type ChargeComposition = "parent-only" | "parent-base-plus-children";

export interface MultipackQuote {
  readonly definitionId: string;
  readonly currency: "USD";
  readonly pricingMode: "fixed" | "per-item";
  readonly chargeComposition: ChargeComposition;
  readonly parentQuantity: number;
  readonly commercialChargeMinor: string;
  readonly parentBaseMinor: string;
  readonly childMerchandiseMinor: string;
  readonly childDiscountMinor: string;
  readonly componentAllocatedMinorSum: string;
  readonly components: readonly AllocatedComponent[];
}

export interface StockFact {
  readonly sku: string;
  readonly available: number;
}

export interface MultipackAvailabilityComponent {
  readonly lineId: string;
  readonly sku: string;
  readonly quantity: number;
}

export interface MultipackAvailabilityInput {
  readonly components: readonly MultipackAvailabilityComponent[];
  readonly parentQuantity: number;
  readonly stock: readonly StockFact[];
}

export interface SkuAvailability {
  readonly sku: string;
  readonly lineIds: readonly string[];
  readonly demandPerParent: number;
  readonly requiredUnits: number;
  readonly onHand: number;
  readonly completeParents: number;
  /** Units left after complete parents. They do not form another pack. */
  readonly partialUnits: number;
  readonly deficit: number;
}

export interface MultipackAvailability {
  readonly parentQuantity: number;
  readonly availableParentQuantity: number;
  readonly fulfillable: boolean;
  readonly components: readonly SkuAvailability[];
}

interface IdentityLine {
  readonly lineId: string;
  readonly sku: string;
  readonly quantityPerParent: number;
}

interface PricedLine extends IdentityLine {
  readonly referenceUnitMinor: bigint;
  readonly taxClass: string | null;
}

interface DemandRow {
  readonly sku: string;
  readonly lineIds: readonly string[];
  readonly demandPerParent: number;
}

function fail(code: MultipackMathCode, message: string): never {
  throw new MultipackMathError(code, message);
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIdentity(value: unknown, label: string, code: MultipackMathCode): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    fail(code, `${label} must be a non-empty string without surrounding whitespace`);
  }
  return value;
}

function parseMinor(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !MINOR_PATTERN.test(value)) {
    fail("INVALID_MONEY", `${label} must be a non-negative integer string without leading zeros`);
  }
  const minor = BigInt(value);
  if (minor > MAX_SAFE_MINOR) {
    fail("INVALID_MONEY", `${label} must be a safe integer`);
  }
  return minor;
}

function formatMinor(value: bigint, label: string): string {
  if (value < 0n || value > MAX_SAFE_MINOR) {
    fail("MONEY_OVERFLOW", `${label} is outside the safe integer range`);
  }
  return value.toString();
}

function parsePositiveQuantity(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fail("INVALID_QUANTITY", `${label} must be a positive safe integer`);
  }
  return value;
}

function parseNonNegativeStock(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail("INVALID_STOCK", `${label} must be a non-negative safe integer`);
  }
  return value;
}

function scaleQuantity(perParent: number, parentQuantity: number, label: string): number {
  const total = perParent * parentQuantity;
  if (!Number.isSafeInteger(total)) {
    fail("QUANTITY_OVERFLOW", `${label} overflows a safe integer`);
  }
  return total;
}

function multiplyMinor(minor: bigint, quantity: number, label: string): bigint {
  const product = minor * BigInt(quantity);
  if (product > MAX_SAFE_MINOR) {
    fail("MONEY_OVERFLOW", `${label} overflows a safe integer`);
  }
  return product;
}

function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

/**
 * Split `total` across `weights` so the parts sum to `total`.
 * Extra cents go to the largest remainders. Equal remainders prefer the
 * earlier line, which keeps duplicate SKUs from swapping results.
 */
function allocateByLargestRemainder(total: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 0) fail("INVALID_SELECTION", "allocation requires at least one line");
  if (total === 0n) return weights.map(() => 0n);
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0n);
  if (weightSum <= 0n) fail("INVALID_MONEY", "allocation weight must be positive");
  const rows = weights.map((weight, index) => {
    const numerator = total * weight;
    return {
      index,
      base: numerator / weightSum,
      remainder: numerator % weightSum,
    };
  });
  let remaining = total - rows.reduce((sum, row) => sum + row.base, 0n);
  if (remaining < 0n) fail("MONEY_OVERFLOW", "allocation base exceeded the charge");
  const ranked = [...rows].sort((left, right) => {
    if (left.remainder === right.remainder) return left.index - right.index;
    return left.remainder > right.remainder ? -1 : 1;
  });
  const allocated = weights.map(() => 0n);
  for (const row of ranked) {
    const extra = remaining > 0n ? 1n : 0n;
    allocated[row.index] = row.base + extra;
    remaining -= extra;
  }
  if (remaining !== 0n) fail("MONEY_OVERFLOW", "allocation did not exhaust the charge");
  return allocated;
}

function parseSelection(value: unknown): MultipackSelection {
  if (!plainObject(value)) fail("INVALID_DEFINITION", "selection must be an object");
  if (value.kind === "exact") {
    const count = value.count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
      fail("INVALID_DEFINITION", "selection.count must be a positive safe integer");
    }
    return { kind: "exact", count };
  }
  if (value.kind === "range") {
    const min = value.min;
    const max = value.max;
    if (typeof min !== "number" || !Number.isSafeInteger(min) || min < 1) {
      fail("INVALID_DEFINITION", "selection.min must be a positive safe integer");
    }
    if (typeof max !== "number" || !Number.isSafeInteger(max) || max < min) {
      fail("INVALID_DEFINITION", "selection.max must be a safe integer greater than or equal to min");
    }
    return { kind: "range", min, max };
  }
  fail("INVALID_DEFINITION", "selection.kind must be exact or range");
}

function assertSelectionCount(selection: MultipackSelection, total: number): void {
  if (selection.kind === "exact" && total !== selection.count) {
    fail("INVALID_SELECTION", "selected quantity must equal the exact pack count");
  }
  if (selection.kind === "range" && (total < selection.min || total > selection.max)) {
    fail("INVALID_SELECTION", "selected quantity must fall within the pack range");
  }
}

interface ParsedPricing {
  readonly mode: "fixed" | "per-item";
  readonly parentUnitMinor: bigint;
  readonly childDiscountBasisPoints: number;
}

function parsePricing(value: unknown): ParsedPricing {
  if (!plainObject(value)) fail("INVALID_DEFINITION", "pricing must be an object");
  if (value.mode === "fixed") {
    return {
      mode: "fixed",
      parentUnitMinor: parseMinor(value.parentUnitMinor, "pricing.parentUnitMinor"),
      childDiscountBasisPoints: 0,
    };
  }
  if (value.mode === "per-item") {
    const basisPoints = value.childDiscountBasisPoints;
    if (
      typeof basisPoints !== "number" ||
      !Number.isSafeInteger(basisPoints) ||
      basisPoints < 0 ||
      basisPoints > 10000
    ) {
      fail(
        "INVALID_DEFINITION",
        "pricing.childDiscountBasisPoints must be an integer from 0 through 10000",
      );
    }
    return {
      mode: "per-item",
      parentUnitMinor: parseMinor(value.parentBaseUnitMinor, "pricing.parentBaseUnitMinor"),
      childDiscountBasisPoints: basisPoints,
    };
  }
  fail("INVALID_DEFINITION", "pricing.mode must be fixed or per-item");
}

function parseDefinition(value: unknown): {
  readonly definitionId: string;
  readonly pricing: ParsedPricing;
  readonly selection: MultipackSelection;
} {
  if (!plainObject(value)) fail("INVALID_DEFINITION", "definition must be an object");
  return {
    definitionId: parseIdentity(value.definitionId, "definitionId", "INVALID_DEFINITION"),
    pricing: parsePricing(value.pricing),
    selection: parseSelection(value.selection),
  };
}

function parseTaxClass(value: unknown): string | null {
  if (value === undefined) return null;
  return parseIdentity(value, "taxClass", "INVALID_SELECTION");
}

function parseIdentityLines(value: unknown, requirePrice: boolean): PricedLine[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail("INVALID_SELECTION", "components must be a non-empty array");
  }
  const seen = new Set<string>();
  const lines: PricedLine[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    if (!plainObject(entry)) fail("INVALID_SELECTION", `components[${index}] must be an object`);
    const lineId = parseIdentity(entry.lineId, `components[${index}].lineId`, "INVALID_SELECTION");
    if (seen.has(lineId)) fail("DUPLICATE_LINE", `components[${index}].lineId repeats ${lineId}`);
    seen.add(lineId);
    const sku = parseIdentity(entry.sku, `components[${index}].sku`, "INVALID_SELECTION");
    const quantityPerParent = parsePositiveQuantity(
      entry.quantity,
      `components[${index}].quantity`,
    );
    const referenceUnitMinor = requirePrice
      ? parseMinor(entry.referenceUnitMinor, `components[${index}].referenceUnitMinor`)
      : 0n;
    lines.push({
      lineId,
      sku,
      quantityPerParent,
      referenceUnitMinor,
      taxClass: requirePrice ? parseTaxClass(entry.taxClass) : null,
    });
  }
  return lines;
}

function selectedUnitCount(lines: readonly IdentityLine[]): number {
  let total = 0;
  for (const line of lines) {
    total += line.quantityPerParent;
    if (!Number.isSafeInteger(total)) {
      fail("QUANTITY_OVERFLOW", "selected quantity overflows a safe integer");
    }
  }
  return total;
}

function aggregateDemand(lines: readonly IdentityLine[]): DemandRow[] {
  const rows: Array<{ sku: string; lineIds: string[]; demandPerParent: number }> = [];
  const indexBySku = new Map<string, number>();
  for (const line of lines) {
    const found = indexBySku.get(line.sku);
    if (found === undefined) {
      indexBySku.set(line.sku, rows.length);
      rows.push({
        sku: line.sku,
        lineIds: [line.lineId],
        demandPerParent: line.quantityPerParent,
      });
      continue;
    }
    const row = rows[found];
    if (row === undefined) fail("QUANTITY_OVERFLOW", "demand row was missing");
    const demandPerParent = row.demandPerParent + line.quantityPerParent;
    if (!Number.isSafeInteger(demandPerParent)) {
      fail("QUANTITY_OVERFLOW", "duplicate SKU demand overflows a safe integer");
    }
    row.lineIds.push(line.lineId);
    row.demandPerParent = demandPerParent;
  }
  return rows.map((row) => ({
    sku: row.sku,
    lineIds: Object.freeze([...row.lineIds]),
    demandPerParent: row.demandPerParent,
  }));
}

function assertUniformTax(lines: readonly PricedLine[]): void {
  const first = lines[0];
  if (first === undefined) return;
  for (const line of lines) {
    if (line.taxClass !== first.taxClass) {
      fail("MIXED_TAX_CLASS", "fixed-price allocation requires one tax class across child SKUs");
    }
  }
}

function sumMinor(values: readonly bigint[], label: string): bigint {
  let total = 0n;
  for (const value of values) {
    total += value;
    if (total > MAX_SAFE_MINOR) fail("MONEY_OVERFLOW", `${label} overflows a safe integer`);
  }
  return total;
}

export function quoteMultipack(input: MultipackQuoteInput): MultipackQuote {
  return quoteValidated(input);
}

function quoteValidated(input: unknown): MultipackQuote {
  if (!plainObject(input)) fail("INVALID_DEFINITION", "quote input must be an object");
  const definition = parseDefinition(input.definition);
  const lines = parseIdentityLines(input.components, true);
  const parentQuantity = parsePositiveQuantity(input.parentQuantity, "parentQuantity");
  assertSelectionCount(definition.selection, selectedUnitCount(lines));
  if (definition.pricing.mode === "fixed") assertUniformTax(lines);

  const scaled = lines.map((line) => ({
    ...line,
    totalQuantity: scaleQuantity(line.quantityPerParent, parentQuantity, `${line.lineId} quantity`),
  }));
  const referenceSubtotals = scaled.map((line) =>
    multiplyMinor(line.referenceUnitMinor, line.totalQuantity, `${line.lineId} reference subtotal`),
  );
  const childMerchandise = sumMinor(referenceSubtotals, "child merchandise");

  let parentBase = 0n;
  let childDiscount = 0n;
  let allocated: bigint[];
  let chargeComposition: ChargeComposition;
  if (definition.pricing.mode === "fixed") {
    parentBase = multiplyMinor(
      definition.pricing.parentUnitMinor,
      parentQuantity,
      "fixed parent charge",
    );
    const weights =
      childMerchandise === 0n
        ? scaled.map((line) => BigInt(line.totalQuantity))
        : referenceSubtotals;
    allocated = allocateByLargestRemainder(parentBase, weights);
    chargeComposition = "parent-only";
  } else {
    parentBase = multiplyMinor(
      definition.pricing.parentUnitMinor,
      parentQuantity,
      "per-item parent base",
    );
    childDiscount =
      childMerchandise === 0n
        ? 0n
        : roundHalfUp(
            childMerchandise * BigInt(definition.pricing.childDiscountBasisPoints),
            10000n,
          );
    if (childDiscount > childMerchandise) {
      fail("MONEY_OVERFLOW", "child discount exceeds child merchandise");
    }
    const discounts =
      childDiscount === 0n
        ? scaled.map(() => 0n)
        : allocateByLargestRemainder(childDiscount, referenceSubtotals);
    allocated = discounts.map((discount, index) => {
      const subtotal = referenceSubtotals[index];
      if (subtotal === undefined || discount > subtotal) {
        fail("MONEY_OVERFLOW", "line discount exceeds its reference subtotal");
      }
      return subtotal - discount;
    });
    chargeComposition = "parent-base-plus-children";
  }

  const allocatedSum = sumMinor(allocated, "component allocation");
  const commercial = sumMinor(
    chargeComposition === "parent-only" ? [allocatedSum] : [parentBase, allocatedSum],
    "commercial charge",
  );
  if (chargeComposition === "parent-only" && allocatedSum !== parentBase) {
    fail("MONEY_OVERFLOW", "fixed allocation does not equal the parent charge");
  }

  const components = Object.freeze(
    scaled.map((line, index) => {
      const referenceSubtotal = referenceSubtotals[index];
      const allocatedMinor = allocated[index];
      if (referenceSubtotal === undefined || allocatedMinor === undefined) {
        fail("MONEY_OVERFLOW", "allocation row was missing");
      }
      return Object.freeze({
        lineId: line.lineId,
        sku: line.sku,
        quantityPerParent: line.quantityPerParent,
        totalQuantity: line.totalQuantity,
        referenceUnitMinor: formatMinor(line.referenceUnitMinor, `${line.lineId} reference price`),
        referenceSubtotalMinor: formatMinor(referenceSubtotal, `${line.lineId} reference subtotal`),
        allocatedMinor: formatMinor(allocatedMinor, `${line.lineId} allocation`),
        taxClass: line.taxClass,
      });
    }),
  );

  return Object.freeze({
    definitionId: definition.definitionId,
    currency: "USD",
    pricingMode: definition.pricing.mode,
    chargeComposition,
    parentQuantity,
    commercialChargeMinor: formatMinor(commercial, "commercial charge"),
    parentBaseMinor: formatMinor(parentBase, "parent base"),
    childMerchandiseMinor: formatMinor(childMerchandise, "child merchandise"),
    childDiscountMinor: formatMinor(childDiscount, "child discount"),
    componentAllocatedMinorSum: formatMinor(allocatedSum, "component allocation"),
    components,
  });
}

export function multipackAvailability(input: MultipackAvailabilityInput): MultipackAvailability {
  return availabilityValidated(input);
}

function availabilityValidated(input: unknown): MultipackAvailability {
  if (!plainObject(input)) fail("INVALID_DEFINITION", "availability input must be an object");
  const lines = parseIdentityLines(input.components, false);
  const parentQuantity = parsePositiveQuantity(input.parentQuantity, "parentQuantity");
  if (!Array.isArray(input.stock)) fail("INVALID_STOCK", "stock must be an array");

  const onHand = new Map<string, number>();
  for (let index = 0; index < input.stock.length; index += 1) {
    const entry: unknown = input.stock[index];
    if (!plainObject(entry)) fail("INVALID_STOCK", `stock[${index}] must be an object`);
    const sku = parseIdentity(entry.sku, `stock[${index}].sku`, "INVALID_STOCK");
    if (onHand.has(sku)) fail("INVALID_STOCK", `stock lists ${sku} more than once`);
    onHand.set(sku, parseNonNegativeStock(entry.available, `stock[${index}].available`));
  }

  const demand = aggregateDemand(lines);
  let availableParentQuantity = Number.MAX_SAFE_INTEGER;
  const components = demand.map((row) => {
    const available = onHand.get(row.sku);
    if (available === undefined) {
      fail("MISSING_STOCK_FACT", `stock fact is missing for ${row.sku}`);
    }
    const requiredUnits = scaleQuantity(row.demandPerParent, parentQuantity, `${row.sku} demand`);
    const completeParents = Math.floor(available / row.demandPerParent);
    if (completeParents < availableParentQuantity) availableParentQuantity = completeParents;
    return Object.freeze({
      sku: row.sku,
      lineIds: row.lineIds,
      demandPerParent: row.demandPerParent,
      requiredUnits,
      onHand: available,
      completeParents,
      partialUnits: available % row.demandPerParent,
      deficit: requiredUnits > available ? requiredUnits - available : 0,
    });
  });

  return Object.freeze({
    parentQuantity,
    availableParentQuantity,
    fulfillable: availableParentQuantity >= parentQuantity,
    components: Object.freeze(components),
  });
}
