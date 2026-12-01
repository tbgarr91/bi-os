/** POD-F1 to POD-F9 run through the real metric engine. Synthetic data; every result is CANDIDATE_UNAPPROVED. */
import { describe, expect, it } from "vitest";
import {
  allocate, allocateDiscount, allocateShipments, feeRate, format, linkPayments, listedSpread, mapRows, matchChargeRefs, money, netProductRevenue, netSales, orderContribution, orderCount,
  parseCsv, parseDecimal, podOrderComponents, productionCost, reprintCost, shippingRecovery, shippingSubsidy, skuContribution, sub, type Fact, type Mapping, type OrderLine, type Slot, type SupplierCharge,
} from "@bi-os/core";
import { podFixtures } from "./index";

const usd = (s: string) => parseDecimal(s, "USD");
const act = (s: string): Slot => ({ amount: usd(s), basis: "actual" });
const fx = (id: string) => podFixtures.find((f) => f.id === id) as any;
const charge = (kind: SupplierCharge["kind"], amount: string | null, o: Partial<SupplierCharge> = {}): SupplierCharge =>
  ({ kind, externalId: `${kind}-${o.lineRef ?? "o"}-${o.shipmentRef ?? ""}`, orderRef: "O1", amount: amount === null ? null : usd(amount), occurredOn: "2026-03-01", sourceRow: 1, ...o });

/** The founder-example order: customer side + supplier charges, built the way the app will build it. */
function founderOrder(i: any, extra: SupplierCharge[] = [], over: { revenue?: Slot | null; fee?: Slot } = {}) {
  const charges = [charge("production", i.supplier_production), charge("supplier_shipping", i.supplier_shipping), charge("supplier_tax", i.supplier_tax ?? "0.00"), ...extra];
  return orderContribution(podOrderComponents({ currency: "USD", orderRef: "O1", netProductRevenue: over.revenue !== undefined ? over.revenue : act(i.product_price), netShippingRevenue: act(i.customer_shipping_charged), paymentFees: "fee" in over ? (over.fee as Slot) : act(i.processor_fee), otherVariable: act(i.extra_variable_costs) }, charges));
}

describe("POD-F1 Shopify-only store, fee from the order transaction, no Stripe", () => {
  const f = fx("POD-F1");
  const mapping: Mapping = { kind: { column: "type", values: { order: "order", payment: "payment", fee: "fee" } }, externalId: "id", amount: "amount", currency: { column: "currency" }, occurredOn: "date", related: { column: "refs", separator: ";" } };
  const facts = mapRows(parseCsv("type,id,amount,currency,date,refs\norder,O1,46.00,USD,2026-03-01,\npayment,P1,50.99,USD,2026-03-01,O1\nfee,F1,1.63,USD,2026-03-01,P1\n").rows, mapping).facts;
  it("uses the actual fee row and needs no Stripe connection", () => {
    const fee = facts.find((x) => x.kind === "fee")!.amount!;
    expect(feeRate(facts, "USD").availability).toBe("complete");
    const r = founderOrder(f.inputs, [], { fee: { amount: fee, basis: "actual" } });
    expect(r.availability).toBe("complete");
    expect(format(r.value!.contribution)).toBe(format(usd(f.expected.order_contribution)));
    expect(r.value!.marginBps).toBe(f.expected.contribution_margin_bps);
  });
  it("with no fee row at all the contribution is unavailable, not computed with a zero fee", () => {
    const r = founderOrder(f.inputs, [], { fee: null });
    expect(r.availability).toBe("unavailable");
    expect(r.coverage.missing).toContain("paymentFees");
  });
});

describe("POD-F2 supplier tax is its own cost line", () => {
  it("reduces contribution and never touches revenue or customer-collected tax", () => {
    const f = fx("POD-F2");
    const r = founderOrder(f.inputs, [], {});
    expect(format(r.value!.revenue)).toBe(format(usd(f.expected.eligible_order_revenue)));
    expect(format(r.value!.contribution)).toBe(format(usd(f.expected.order_contribution)));
  });
});

describe("POD-F3 one order, two products, several shipments", () => {
  const f = fx("POD-F3");
  const lines: OrderLine[] = f.inputs.lines.map((l: any) => ({ lineRef: l.lineRef, sku: l.sku, gross: usd(l.gross), quantity: l.quantity }));
  const ship = (s: any) => ({ ref: s.ref, cost: usd(s.cost), lineRefs: s.lineRefs });
  it("each shipment is charged to its own lines; an unknown line leaves the cost unallocated", () => {
    const a = allocateShipments("USD", lines, f.inputs.separate_shipments.map(ship), "revenue");
    expect(format(a.perLine.get("L1")!.amount!)).toBe(format(usd(f.expected.separate.L1)));
    expect(format(a.perLine.get("L2")!.amount!)).toBe(format(usd(f.expected.separate.L2)));
    expect(format(a.unallocated)).toBe(format(usd(f.expected.separate.unallocated)));
    expect(a.notes.join()).toMatch(/S3/);
  });
  it("a shared shipment is split by the declared rule and adds up exactly", () => {
    const a = allocateShipments("USD", lines, [ship(f.inputs.shared_shipment)], f.inputs.shared_shipment.rule);
    expect(format(a.perLine.get("L1")!.amount!)).toBe(format(usd(f.expected.shared.L1)));
    expect(format(a.perLine.get("L2")!.amount!)).toBe(format(usd(f.expected.shared.L2)));
    expect(a.perLine.get("L1")!.amount!.cents + a.perLine.get("L2")!.amount!.cents).toBe(100);
  });
  it("an unknown shipment cost makes its lines incomplete instead of zero", () => {
    const a = allocateShipments("USD", lines, [{ ref: "S1", cost: null, lineRefs: ["L1"] }, { ref: "S2", cost: usd("2.50"), lineRefs: ["L2"] }], "revenue");
    expect(a.perLine.get("L1")).toEqual({ amount: null, complete: false });
    expect(a.perLine.get("L2")!.complete).toBe(true);
  });
  it("a line in no shipment is reported as unknown", () => {
    const a = allocateShipments("USD", lines, [{ ref: "S1", cost: usd("3.00"), lineRefs: ["L1"] }], "revenue");
    expect(a.perLine.get("L2")!.complete).toBe(false);
  });
});

describe("POD-F4 partial refund after fulfillment", () => {
  const f = fx("POD-F4");
  it("contribution falls by the refund; supplier costs stay", () => {
    const rev = netProductRevenue({ gross: usd(f.inputs.product_price), discount: usd("0.00"), refunds: [usd(f.inputs.partial_refund)], grossIsNetOfRefunds: false });
    expect(format(rev!.amount)).toBe(format(usd(f.expected.net_product_revenue)));
    const r = founderOrder(f.inputs, [], { revenue: rev });
    expect(format(r.value!.variableCosts)).toBe(format(usd(f.expected.variable_costs)));
    expect(format(r.value!.contribution)).toBe(format(usd(f.expected.order_contribution)));
  });
  it("a source that already reports the net total is not reduced twice", () => {
    const rev = netProductRevenue({ gross: usd("36.00"), discount: usd("0.00"), refunds: [usd("10.00")], grossIsNetOfRefunds: true });
    expect(rev!.amount.cents).toBe(3600);
  });
  it("an unknown refund amount makes the revenue unknown", () => {
    expect(netProductRevenue({ gross: usd("46.00"), discount: usd("0.00"), refunds: [null], grossIsNetOfRefunds: false })).toBeNull();
    expect(netProductRevenue({ gross: usd("46.00"), discount: null, refunds: [], grossIsNetOfRefunds: false })).toBeNull();
  });
});

describe("POD-F5 reprint at merchant expense", () => {
  it("adds a cost and no revenue", () => {
    const f = fx("POD-F5");
    const r = founderOrder(f.inputs, [charge("reprint", f.inputs.reprint)]);
    expect(format(r.value!.revenue)).toBe(format(usd(f.expected.eligible_order_revenue)));
    expect(format(r.value!.contribution)).toBe(format(usd(f.expected.order_contribution)));
  });
  it("POD.REPRINT_COST sums reprints and reads none as none", () => {
    expect(reprintCost([charge("reprint", "20.45")], "USD").value!.cents).toBe(2045);
    const none = reprintCost([], "USD");
    expect(none.value!.cents).toBe(0);
    expect(none.coverage.present).toContain("reprints: none recorded");
    expect(reprintCost([charge("reprint", null)], "USD").availability).toBe("unavailable");
  });
});

describe("POD-F6 discount across lines with a later refund", () => {
  it("splits the discount exactly and counts the refund once", () => {
    const f = fx("POD-F6");
    const lines: OrderLine[] = f.inputs.lines.map((l: any) => ({ lineRef: l.lineRef, sku: l.sku, gross: usd(l.gross), quantity: l.quantity }));
    const a = allocateDiscount(lines, usd(f.inputs.discount))!;
    expect(a.map((x) => format(x.discount))).toEqual([format(usd(f.expected.discount_allocation.L1)), format(usd(f.expected.discount_allocation.L2))]);
    expect(a.reduce((s, x) => s + x.discount.cents, 0)).toBe(461);
    const rev = netProductRevenue({ gross: usd("46.00"), discount: usd(f.inputs.discount), refunds: [usd(f.inputs.refund)], grossIsNetOfRefunds: false });
    expect(format(rev!.amount)).toBe(format(usd(f.expected.net_product_revenue)));
  });
});

describe("POD-F7 no supplier invoice yet", () => {
  it("contribution is unavailable and the listed spread stays an estimate", () => {
    const f = fx("POD-F7");
    const r = orderContribution(podOrderComponents({ currency: "USD", orderRef: "O1", netProductRevenue: act(f.inputs.product_price), netShippingRevenue: act(f.inputs.customer_shipping_charged), paymentFees: act(f.inputs.processor_fee) }, []));
    expect(r.availability).toBe(f.expected.contribution_availability);
    expect(r.value).toBeNull();
    expect(r.coverage.missing).toEqual(expect.arrayContaining(["productCost", "supplierShipping", "supplierTax"]));
    const s = listedSpread(usd(f.inputs.product_price), usd(f.inputs.listed_base_cost));
    expect(format(s.value!)).toBe(format(usd(f.expected.listed_spread)));
    expect(s.availability).toBe(f.expected.listed_spread_availability);
    expect(s.label).toMatch(/not profit/);
    expect(listedSpread(null, usd("1.00")).availability).toBe("unavailable");
  });
});

describe("POD-F8 Stripe payment-link sale", () => {
  it("is its own sale, counted once, and is not linked to a Shopify order by amount or date", () => {
    const f = fx("POD-F8");
    const i = f.inputs;
    const facts: Fact[] = [
      { kind: "order", externalId: i.shopify_order.id, amount: usd(i.shopify_order.amount), occurredOn: i.shopify_order.date, relatedIds: [], sourceRow: 1 },
      { kind: "order", externalId: i.link_sale.id, amount: usd(i.link_sale.amount), occurredOn: i.link_sale.date, relatedIds: [], sourceRow: 2 },
      ...i.payments.map((p: any, n: number): Fact => ({ kind: "payment", externalId: p.id, amount: usd("46.00"), occurredOn: "2026-03-01", relatedIds: p.related, sourceRow: 3 + n })),
    ];
    expect(orderCount(facts, "USD").value).toBe(f.expected.order_count);
    expect(format(netSales(facts, "USD", { orderAmountsNetOfDiscounts: true }).value!)).toBe(format(usd(f.expected.net_sales)));
    const l = linkPayments(facts);
    expect(l.linked.map((x) => [x.paymentId, x.orderId])).toEqual(f.expected.linked);
    expect(l.unlinked).toEqual(f.expected.unlinked);
  });
});

describe("POD-F9 supplier invoice with a different order reference format", () => {
  it("identical = matched, different format = candidate for review, amount alone = unmatched", () => {
    const f = fx("POD-F9");
    const m = matchChargeRefs(f.inputs.charge_refs, f.inputs.store_orders);
    const by = Object.fromEntries(m.map((x) => [x.orderRef, x])) as Record<string, (typeof m)[number]>;
    expect(by["PF-1001"]!.status).toBe(f.expected["PF-1001"]);
    expect(by["PF-1001"]!.candidates).toEqual(["#1001"]);
    expect(by["1002"]!.status).toBe(f.expected["1002"]);
    expect(by["9999"]!.status).toBe(f.expected["9999"]);
  });
  it("a candidate does not cost the order: only identical references attach charges", () => {
    const r = orderContribution(podOrderComponents({ currency: "USD", orderRef: "#1001", netProductRevenue: act("46.00"), netShippingRevenue: act("4.99"), paymentFees: act("1.63") }, [charge("production", "20.45", { orderRef: "PF-1001" })]));
    expect(r.availability).toBe("unavailable");
  });
  it("several orders that fit loosely are all candidates, never one guess", () => {
    const m = matchChargeRefs(["SH-1001"], ["#1001", "A-1001"]);
    expect(m[0]!.status).toBe("candidate_needs_review");
    expect(m[0]!.candidates).toHaveLength(2);
  });
});

describe("allocation properties", () => {
  it("parts always add up exactly to the total, for positive and negative totals", () => {
    let seed = 7; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let t = 0; t < 300; t++) {
      const n = 1 + rnd(5), weights = Array.from({ length: n }, () => rnd(5000));
      if (weights.every((w) => w === 0)) continue;
      const total = money((rnd(2) ? 1 : -1) * rnd(100000), "USD");
      const parts = allocate(total, weights)!;
      expect(parts.reduce((s, p) => s + p.cents, 0)).toBe(total.cents);
      parts.forEach((p, i) => { if (weights[i] === 0) expect(p.cents).toBe(0); });
    }
  });
  it("no sensible split returns null instead of picking a line", () => {
    expect(allocate(usd("1.00"), [])).toBeNull();
    expect(allocate(usd("1.00"), [0, 0])).toBeNull();
    expect(allocate(usd("1.00"), [-1, 2])).toBeNull();
  });
});

describe("period metrics from supplier charges", () => {
  const p = { from: "2026-03-01", to: "2026-03-31" };
  const cs = [charge("production", "20.45"), charge("print_surcharge", "2.00"), charge("supplier_shipping", "5.50")];
  it("production cost, shipping subsidy and shipping recovery", () => {
    expect(productionCost(cs, "USD", p).value!.cents).toBe(2245);
    expect(shippingSubsidy(cs, usd("4.99"), "USD", p).value!.cents).toBe(51);
    expect(shippingRecovery(cs, usd("4.99"), "USD", p).value).toBe(9073);
  });
  it("a negative subsidy means shipping recovers more than it costs", () => {
    expect(shippingSubsidy(cs, usd("7.00"), "USD", p).value!.cents).toBe(-150);
  });
  it("missing inputs are unavailable, never zero", () => {
    expect(productionCost([], "USD", p).availability).toBe("unavailable");
    expect(productionCost([charge("production", null)], "USD", p).availability).toBe("unavailable");
    expect(shippingSubsidy(cs, null, "USD", p).availability).toBe("unavailable");
    expect(shippingSubsidy([charge("production", "1.00")], usd("4.99"), "USD", p).availability).toBe("unavailable");
    expect(shippingRecovery([charge("supplier_shipping", "0.00")], usd("4.99"), "USD", p).availability).toBe("unavailable");
  });
  it("undated charges are excluded from the period and reported", () => {
    const r = productionCost([...cs, charge("production", "9.00", { occurredOn: null })], "USD", p);
    expect(r.availability).toBe("partial");
    expect(r.coverage.missing.join()).toMatch(/undated/);
    expect(r.value!.cents).toBe(2245);
  });
  it("another currency is never converted", () => {
    expect(shippingSubsidy(cs, parseDecimal("4.99", "EUR"), "USD", p).availability).toBe("unavailable");
  });
});

describe("POD.SKU_CONTRIBUTION", () => {
  const lines: OrderLine[] = [{ lineRef: "L1", sku: "TEE-S", gross: usd("30.00"), quantity: 1 }, { lineRef: "L2", sku: "MUG-1", gross: usd("16.00"), quantity: 1 }];
  const charges = [
    charge("production", "12.00", { lineRef: "L1" }), charge("supplier_tax", "0.00", { lineRef: "L1" }),
    charge("production", "8.45", { lineRef: "L2" }), charge("supplier_tax", "0.00", { lineRef: "L2" }),
  ];
  const shipments = [{ ref: "S1", cost: usd("3.00"), lineRefs: ["L1"] }, { ref: "S2", cost: usd("2.50"), lineRefs: ["L2"] }];
  const input = { currency: "USD", orderRef: "O1", lines, discount: usd("0.00"), customerShipping: usd("4.99"), refunds: [] as (never)[], paymentFees: usd("1.63"), charges, shipments, shippingRule: "revenue" as const };
  it("line contributions add up to the order contribution", () => {
    const r = skuContribution(input);
    expect(r.availability).toBe("complete");
    const total = r.value!.reduce((s, l) => s + l.contribution!.cents, 0);
    const order = orderContribution({ currency: "USD", orderRef: "O1", netProductRevenue: act("46.00"), netShippingRevenue: act("4.99"), productCost: act("20.45"), supplierShipping: act("5.50"), supplierTax: act("0.00"), paymentFees: act("1.63"), channelFees: "n/a", packaging: "n/a", reprintCosts: "n/a", otherVariable: "n/a" });
    expect(total).toBe(order.value!.contribution.cents);
    expect(total).toBe(2341);
  });
  it("a line missing a cost shows no figure and the other line still shows", () => {
    const r = skuContribution({ ...input, charges: charges.filter((c) => !(c.lineRef === "L2" && c.kind === "production")) });
    expect(r.availability).toBe("partial");
    expect(r.value![0]!.contribution).not.toBeNull();
    expect(r.value![1]!.contribution).toBeNull();
    expect(r.value![1]!.missing).toContain("production cost");
  });
  it("an unattributed order-level charge on a multi-line order makes every line incomplete", () => {
    const r = skuContribution({ ...input, charges: [...charges, charge("production", "1.00")] });
    expect(r.availability).toBe("unavailable");
    expect(r.coverage.missing).toContain("supplier charges not attributed to a line");
  });
  it("a refund is spread by line revenue and an unknown refund blocks the figure", () => {
    const r = skuContribution({ ...input, refunds: [usd("4.60")] as never });
    expect(r.value!.reduce((s, l) => s + l.contribution!.cents, 0)).toBe(2341 - 460);
    const u = skuContribution({ ...input, refunds: [null] as never });
    expect(u.availability).toBe("unavailable");
  });
  it("revenue is never netted from cost: a single-line order takes its order-level charges", () => {
    const one = skuContribution({ currency: "USD", orderRef: "O1", lines: [lines[0]!], discount: usd("0.00"), customerShipping: usd("4.99"), refunds: [], paymentFees: usd("1.63"), shipments: [], shippingRule: "revenue",
      charges: [charge("production", "20.45"), charge("supplier_tax", "0.00"), charge("supplier_shipping", "5.50")] });
    expect(one.availability).toBe("complete");
    expect(sub(one.value![0]!.revenue!, one.value![0]!.costs!).cents).toBe(one.value![0]!.contribution!.cents);
  });
});
