import { add, money, ratioBps, sub, type Currency, type Money } from "./money";
import type { Fact } from "./facts";
import type { Availability, Component, MetricResult, Period } from "./metrics";
import type { ChargeKind, SupplierCharge } from "./supplier";

/**
 * Print-on-demand building blocks (M3c). Everything is CANDIDATE_UNAPPROVED. Missing inputs never become zero, other
 * currencies are never converted, nothing is called profit, and no cost or discount is counted twice.
 */
const meta = (metricId: string, label: string, basis: string) => ({ metricId, formulaVersion: "0.1.0-draft" as const, approval: "CANDIDATE_UNAPPROVED" as const, label, basis });
const unavailable = <V>(m: ReturnType<typeof meta>, reason: string, missing: string[], inputs: string[] = []): MetricResult<V> =>
  ({ ...m, value: null, availability: "unavailable", coverage: { present: [], missing }, reason, inputs });

/* ---------------------------------------------------------------- allocation */

/**
 * Splits `total` across `weights` exactly (the parts always add up to the total), by the largest-remainder rule; ties go to
 * the lower index so the result is deterministic. Returns null when no sensible split exists (no weights, a bad weight, or
 * all weights zero): the caller must then say the amount is unallocated rather than pick a line.
 */
export function allocate(total: Money, weights: readonly number[]): Money[] | null {
  if (weights.length === 0 || weights.some((w) => !Number.isSafeInteger(w) || w < 0)) return null;
  const sumW = weights.reduce((a, b) => a + BigInt(b), 0n);
  if (sumW === 0n) return null;
  const negative = total.cents < 0;
  const abs = BigInt(Math.abs(total.cents));
  const base = weights.map((w) => (abs * BigInt(w)) / sumW);
  const rem = weights.map((w, i) => ({ i, r: (abs * BigInt(w)) % sumW }));
  let left = abs - base.reduce((a, b) => a + b, 0n);
  rem.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of rem) { if (left <= 0n) break; base[i] = (base[i] as bigint) + 1n; left -= 1n; }
  return base.map((b) => money(negative ? -Number(b) : Number(b), total.currency));
}

export interface OrderLine { readonly lineRef: string; readonly sku: string; readonly gross: Money; readonly quantity: number }

/** Allocates an order-level discount across lines in proportion to line price. Null if it cannot be allocated. */
export function allocateDiscount(lines: readonly OrderLine[], discount: Money): { lineRef: string; discount: Money }[] | null {
  if (lines.some((l) => l.gross.currency !== discount.currency)) return null;
  const parts = allocate(discount, lines.map((l) => l.gross.cents));
  return parts === null ? null : lines.map((l, i) => ({ lineRef: l.lineRef, discount: parts[i] as Money }));
}

/**
 * Net product revenue for one order = gross - discount - refunds, with every unknown kept unknown.
 * `grossIsNetOfRefunds` must be stated by the caller: some sources report an order's CURRENT total (already reduced by
 * refunds). When true the refunds are NOT subtracted again, so a refund is never counted twice.
 */
export function netProductRevenue(i: { gross: Money | null; discount: Money | null; refunds: readonly (Money | null)[]; grossIsNetOfRefunds: boolean }): Component | null {
  if (i.gross === null || i.discount === null) return null;
  const refunds = i.grossIsNetOfRefunds ? [] : i.refunds;
  if (refunds.some((r) => r === null)) return null;
  const all = [i.discount, ...(refunds as Money[])];
  if (all.some((x) => x.currency !== i.gross!.currency)) return null; // not converted
  const out = all.reduce((a, x) => sub(a, x), i.gross);
  return { amount: out, basis: "actual" };
}

export interface Shipment { readonly ref: string; readonly cost: Money | null; readonly lineRefs: readonly string[] }
export type AllocationRule = "revenue" | "quantity";
export interface ShipmentAllocation {
  /** Per line: the allocated shipping cost, or null when some shipment touching that line has an unknown cost. */
  readonly perLine: ReadonlyMap<string, { readonly amount: Money | null; readonly complete: boolean }>;
  /** Cost of shipments that could not be assigned to any known line. Shown, never dropped or spread over everything. */
  readonly unallocated: Money;
  readonly notes: readonly string[];
}

/**
 * POD-F3: each shipment's cost is split over ITS OWN lines only, by the declared rule, so nothing is duplicated.
 * A shipment with an unknown cost makes its lines incomplete; a shipment naming no known line is reported as unallocated.
 */
export function allocateShipments(currency: Currency, lines: readonly OrderLine[], shipments: readonly Shipment[], rule: AllocationRule): ShipmentAllocation {
  const notes: string[] = [];
  const known = new Map(lines.map((l) => [l.lineRef, l]));
  const perLine = new Map<string, { amount: Money | null; complete: boolean }>(lines.map((l) => [l.lineRef, { amount: money(0, currency), complete: true }]));
  let unallocated = money(0, currency);
  const touched = new Set<string>();
  const bad = (l: string) => { const c = perLine.get(l)!; perLine.set(l, { amount: null, complete: false }); void c; };
  for (const s of shipments) {
    const refs = [...new Set(s.lineRefs)].filter((r) => known.has(r));
    refs.forEach((r) => touched.add(r));
    if (s.cost === null || s.cost.currency !== currency) {
      notes.push(`shipment ${s.ref}: cost unknown or in another currency; its lines are incomplete`);
      refs.forEach(bad);
      continue;
    }
    if (refs.length === 0) { unallocated = add(unallocated, s.cost); notes.push(`shipment ${s.ref}: names no known line; cost left unallocated`); continue; }
    const weights = refs.map((r) => rule === "quantity" ? (known.get(r) as OrderLine).quantity : (known.get(r) as OrderLine).gross.cents);
    const parts = allocate(s.cost, weights);
    if (parts === null) { unallocated = add(unallocated, s.cost); notes.push(`shipment ${s.ref}: cannot be split by ${rule}; cost left unallocated`); continue; }
    refs.forEach((r, k) => { const cur = perLine.get(r)!; if (cur.amount !== null) perLine.set(r, { amount: add(cur.amount, parts[k] as Money), complete: cur.complete }); });
  }
  for (const l of lines) if (!touched.has(l.lineRef)) { notes.push(`line ${l.lineRef}: in no shipment; shipping cost unknown`); bad(l.lineRef); }
  return { perLine, unallocated, notes };
}

/* ---------------------------------------------------------------- estimate that is never profit */

export function listedSpread(retail: Money | null, baseCost: Money | null): MetricResult<Money> {
  const m = meta("POD.LISTED_SPREAD", "Supplier-listed product spread (estimate; not profit)", "listed retail price - supplier displayed base cost; not actual order contribution");
  if (retail === null || baseCost === null) return unavailable(m, "retail price or listed base cost is missing", [retail === null ? "retail price" : "", baseCost === null ? "listed base cost" : ""].filter(Boolean));
  if (retail.currency !== baseCost.currency) return unavailable(m, "retail price and base cost are in different currencies (not converted)", ["same-currency inputs"]);
  return { ...m, value: sub(retail, baseCost), availability: "estimate", coverage: { present: ["retail price", "listed base cost"], missing: ["actual supplier charges"] }, reason: "an estimate from listed prices, not an actual cost", inputs: [] };
}

/* ---------------------------------------------------------------- metrics from supplier charges */

function pick(charges: readonly SupplierCharge[], kinds: readonly ChargeKind[], currency: Currency, period?: Period) {
  const ofKind = charges.filter((c) => kinds.includes(c.kind));
  const undated = period ? ofKind.filter((c) => c.occurredOn === null) : [];
  const inRange = period ? ofKind.filter((c) => c.occurredOn !== null && c.occurredOn >= period.from && c.occurredOn <= period.to) : ofKind;
  const unknown = inRange.filter((c) => c.amount === null);
  const other = inRange.filter((c) => c.amount !== null && c.amount.currency !== currency);
  const usable = inRange.filter((c) => c.amount !== null && c.amount.currency === currency);
  const gaps: string[] = [];
  if (unknown.length) gaps.push(`${unknown.length} charges with unknown amount`);
  if (other.length) gaps.push(`${other.length} charges in another currency (not converted)`);
  if (undated.length) gaps.push(`${undated.length} undated charges excluded from the period`);
  const total = usable.reduce((a, c) => add(a, c.amount as Money), money(0, currency));
  return { all: inRange, unknown, other, usable, undated, gaps, total, ids: inRange.map((c) => c.externalId) };
}

export function productionCost(charges: readonly SupplierCharge[], currency: Currency, period?: Period): MetricResult<Money> {
  const m = meta("POD.PRODUCTION_COST", "POD production cost (actual supplier charges)", "sum of production and print-surcharge charges in the period; estimates are not used");
  const p = pick(charges, ["production", "print_surcharge"], currency, period);
  if (p.all.length === 0) return unavailable(m, "no production charges in the period; cost is unknown, not zero", ["production charges", ...p.gaps]);
  if (p.unknown.length || p.other.length) return unavailable(m, "a charge amount is unknown or in another currency", p.gaps, p.ids);
  return { ...m, value: p.total, availability: p.gaps.length ? "partial" : "complete", coverage: { present: ["production charges"], missing: p.gaps }, reason: null, inputs: p.ids };
}

export function reprintCost(charges: readonly SupplierCharge[], currency: Currency, period?: Period): MetricResult<Money> {
  const m = meta("POD.REPRINT_COST", "POD reprint and replacement cost", "sum of reprint charges in the period; a period with no reprint rows is read as no reprints (approved reading rule 2)");
  const p = pick(charges, ["reprint"], currency, period);
  if (p.unknown.length || p.other.length) return unavailable(m, "a reprint amount is unknown or in another currency", p.gaps, p.ids);
  const none = p.all.length === 0;
  return { ...m, value: p.total, availability: p.gaps.length ? "partial" : "complete", coverage: { present: [none ? "reprints: none recorded" : "reprint charges"], missing: p.gaps }, reason: null, inputs: p.ids };
}

export function shippingSubsidy(charges: readonly SupplierCharge[], customerShipping: Money | null, currency: Currency, period?: Period): MetricResult<Money> {
  const m = meta("POD.SHIP_SUBSIDY", "Shipping subsidy (supplier shipping paid - shipping charged to customers)", "positive = the merchant pays more shipping than customers pay; negative = shipping recovers more than it costs");
  const p = pick(charges, ["supplier_shipping"], currency, period);
  const missing = [...p.gaps];
  if (customerShipping === null) missing.push("customer shipping revenue");
  if (p.all.length === 0) missing.push("supplier shipping charges");
  if (customerShipping === null || p.all.length === 0) return unavailable(m, "an input is missing; nothing is assumed to be zero", missing, p.ids);
  if (p.unknown.length || p.other.length || customerShipping.currency !== currency) return unavailable(m, "an amount is unknown or in another currency", missing, p.ids);
  return { ...m, value: sub(p.total, customerShipping), availability: p.gaps.length ? "partial" : "complete", coverage: { present: ["supplier shipping charges", "customer shipping revenue"], missing: p.gaps }, reason: null, inputs: p.ids };
}

export function shippingRecovery(charges: readonly SupplierCharge[], customerShipping: Money | null, currency: Currency, period?: Period): MetricResult<number> {
  const m = meta("ECOM.SHIP_RECOVERY", "Shipping recovery rate (basis points)", "shipping charged to customers / supplier shipping paid; sales tax excluded");
  const p = pick(charges, ["supplier_shipping"], currency, period);
  const missing = [...p.gaps];
  if (customerShipping === null) missing.push("customer shipping revenue");
  if (p.all.length === 0) missing.push("supplier shipping charges");
  if (customerShipping === null || p.all.length === 0) return unavailable(m, "an input is missing; nothing is assumed to be zero", missing, p.ids);
  if (p.unknown.length || p.other.length || customerShipping.currency !== currency) return unavailable(m, "an amount is unknown or in another currency", missing, p.ids);
  const value = ratioBps(customerShipping, p.total);
  if (value === null) return unavailable(m, "supplier shipping paid is zero: the rate is undefined", missing, p.ids);
  return { ...m, value, availability: p.gaps.length ? "partial" : "complete", coverage: { present: ["supplier shipping charges", "customer shipping revenue"], missing: p.gaps }, reason: null, inputs: p.ids };
}

/* ---------------------------------------------------------------- POD.SKU_CONTRIBUTION for one order */

export interface SkuLineResult {
  readonly lineRef: string;
  readonly sku: string;
  readonly revenue: Money | null;
  readonly costs: Money | null;
  readonly contribution: Money | null;
  readonly missing: readonly string[];
}
export interface SkuInput {
  readonly currency: Currency;
  readonly orderRef: string;
  readonly lines: readonly OrderLine[];
  readonly discount: Money | null;
  /** Order-level amounts allocated by line revenue (the declared rule). null = unknown. Use money(0) only if known to be zero. */
  readonly customerShipping: Money | null;
  readonly refunds: readonly (Money | null)[];
  readonly paymentFees: Money | null;
  readonly charges: readonly SupplierCharge[];
  readonly shipments: readonly Shipment[];
  readonly shippingRule: AllocationRule;
}

/**
 * Per-line contribution for one order. Revenue-side and fee amounts are spread by line revenue; production, print, tax and
 * reprint charges go to the line they name (`lineRef`); supplier shipping goes through the shipments. An order-level charge
 * with no line is only attributed when the order has exactly one line, otherwise every line says it is incomplete. The
 * line contributions add up to the order's contribution when the order is complete (checked in the tests).
 */
export function skuContribution(i: SkuInput): MetricResult<SkuLineResult[]> {
  const m = meta("POD.SKU_CONTRIBUTION", "POD SKU contribution (not profit)", "line revenue (net of allocated discount and refunds, plus allocated customer shipping) less that line's supplier charges, allocated shipping and allocated payment fees");
  const cur = i.currency;
  if (i.lines.length === 0) return unavailable(m, "order has no lines", ["order lines"], [i.orderRef]);
  const single = i.lines.length === 1;
  const lineWeights = i.lines.map((l) => l.gross.cents);
  const spread = (total: Money | null): (Money | null)[] => {
    if (total === null || total.currency !== cur) return i.lines.map(() => null);
    const parts = allocate(total, lineWeights);
    return parts === null ? i.lines.map(() => null) : parts;
  };
  const disc = spread(i.discount);
  const ship = spread(i.customerShipping);
  const fee = spread(i.paymentFees);
  const refundTotal: Money | null = i.refunds.some((r) => r === null || r.currency !== cur) ? null : i.refunds.reduce<Money>((a, r) => add(a, r as Money), money(0, cur));
  const ref = spread(refundTotal);
  const alloc = allocateShipments(cur, i.lines, i.shipments, i.shippingRule);

  const results: SkuLineResult[] = i.lines.map((l, k) => {
    const missing: string[] = [];
    if (l.gross.currency !== cur) missing.push("line price in another currency");
    if (disc[k] === null) missing.push("discount");
    if (ship[k] === null) missing.push("customer shipping");
    if (fee[k] === null) missing.push("payment fees");
    if (ref[k] === null) missing.push("refunds");
    const mine = i.charges.filter((c) => c.orderRef === i.orderRef && (c.lineRef === l.lineRef || (c.lineRef === undefined && single)));
    const orderLevel = i.charges.filter((c) => c.orderRef === i.orderRef && c.lineRef === undefined && !single && c.kind !== "supplier_shipping");
    if (orderLevel.length) missing.push("supplier charges not attributed to a line");
    let direct = money(0, cur);
    for (const [name, kinds] of [["production cost", ["production", "print_surcharge"]], ["supplier tax", ["supplier_tax"]]] as const) {
      const rows = mine.filter((c) => (kinds as readonly string[]).includes(c.kind));
      if (rows.length === 0) { missing.push(name); continue; }
      if (rows.some((c) => c.amount === null || c.amount.currency !== cur)) { missing.push(`${name} (unknown amount)`); continue; }
      direct = rows.reduce((a, c) => add(a, c.amount as Money), direct);
    }
    const re = mine.filter((c) => c.kind === "reprint");
    if (re.some((c) => c.amount === null || c.amount.currency !== cur)) missing.push("reprint (unknown amount)");
    else direct = re.reduce((a, c) => add(a, c.amount as Money), direct);
    // supplier shipping: via shipments, or the single line takes its order-level shipping charge
    let shipping: Money | null;
    if (i.shipments.length > 0) {
      const a = alloc.perLine.get(l.lineRef);
      shipping = a && a.complete ? a.amount : null;
      if (shipping === null) missing.push("supplier shipping");
    } else if (single) {
      const rows = i.charges.filter((c) => c.orderRef === i.orderRef && c.kind === "supplier_shipping");
      if (rows.length === 0 || rows.some((c) => c.amount === null || c.amount.currency !== cur)) { shipping = null; missing.push("supplier shipping"); }
      else shipping = rows.reduce((a, c) => add(a, c.amount as Money), money(0, cur));
    } else { shipping = null; missing.push("supplier shipping (no shipments given)"); }
    if (missing.length) return { lineRef: l.lineRef, sku: l.sku, revenue: null, costs: null, contribution: null, missing };
    const revenue = add(sub(sub(l.gross, disc[k] as Money), ref[k] as Money), ship[k] as Money);
    const costs = add(add(direct, shipping as Money), fee[k] as Money);
    return { lineRef: l.lineRef, sku: l.sku, revenue, costs, contribution: sub(revenue, costs), missing };
  });
  const ok = results.filter((r) => r.contribution !== null).length;
  const availability: Availability = ok === results.length ? "complete" : ok === 0 ? "unavailable" : "partial";
  const gaps = [...new Set(results.flatMap((r) => r.missing))];
  return { ...m, value: results, availability, coverage: { present: [`${ok} of ${results.length} lines costed`], missing: [...gaps, ...alloc.notes] }, reason: availability === "complete" ? null : "some lines are missing an input; they show no figure rather than zero", inputs: [i.orderRef] };
}

/* ---------------------------------------------------------------- never match on amount or date alone */

export type MatchStatus = "matched" | "candidate_needs_review" | "unmatched";
export interface ChargeMatch { readonly orderRef: string; readonly status: MatchStatus; readonly candidates: readonly string[]; readonly reason: string }

/** Loose key for comparing references written in different formats ("#1001", "SH-1001", "1001"). Only ever yields a CANDIDATE. */
export function normalizeRef(ref: string): string {
  const t = ref.toLowerCase().replace(/[^a-z0-9]/g, "");
  return t.replace(/^[a-z]+(?=\d)/, "");
}

/**
 * POD-F9. A supplier invoice's order reference matches a store order only when the references are identical (after
 * trimming and ignoring case). A different format that normalizes to the same value is a CANDIDATE that needs review. Equal
 * amounts or dates never match anything, and are not even used here.
 */
export function matchChargeRefs(chargeOrderRefs: readonly string[], orderRefs: readonly string[]): ChargeMatch[] {
  const exact = new Map(orderRefs.map((r) => [r.trim().toLowerCase(), r]));
  const loose = new Map<string, string[]>();
  for (const r of orderRefs) { const k = normalizeRef(r); if (k) loose.set(k, [...(loose.get(k) ?? []), r]); }
  return [...new Set(chargeOrderRefs)].map((raw) => {
    const hit = exact.get(raw.trim().toLowerCase());
    if (hit !== undefined) return { orderRef: raw, status: "matched", candidates: [hit], reason: "identical reference" } as const;
    const cands = loose.get(normalizeRef(raw)) ?? [];
    if (cands.length > 0) return { orderRef: raw, status: "candidate_needs_review", candidates: cands, reason: cands.length > 1 ? "reference format differs and several orders fit; review required" : "reference format differs; a person must confirm" } as const;
    return { orderRef: raw, status: "unmatched", candidates: [], reason: "no order carries this reference; amount or date alone is never used" } as const;
  });
}

/** A payment belongs to an order only when it names that order. Unnamed payments are reported, never guessed by amount/date. */
export function linkPayments(facts: readonly Fact[]): { linked: { paymentId: string; orderId: string }[]; unlinked: string[] } {
  const orders = new Set(facts.filter((f) => f.kind === "order").map((f) => f.externalId));
  const linked: { paymentId: string; orderId: string }[] = [];
  const unlinked: string[] = [];
  for (const p of facts.filter((f) => f.kind === "payment")) {
    const ids = p.relatedIds.filter((r) => orders.has(r));
    if (ids.length === 0) unlinked.push(p.externalId);
    else ids.forEach((o) => linked.push({ paymentId: p.externalId, orderId: o }));
  }
  return { linked, unlinked };
}
