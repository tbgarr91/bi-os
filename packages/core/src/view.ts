import { add, money, type Currency, type Money } from "./money";
import type { Fact } from "./facts";
import type { Availability, MetricResult } from "./metrics";
import type { OrderLineRow, SupplierCharge } from "./supplier";
import type { PeriodContributionValue } from "./period";

/**
 * Screen data contract (M5 input). The screens read these shapes and nothing else: every headline carries a coverage badge
 * that cannot be left out, a partial or unavailable figure is never shown as zero, and no text here calls a result
 * "profit". Everything is CANDIDATE_UNAPPROVED, so every headline also carries the "Unverified" tag.
 */
export type Basis = "order" | "period";
export type HeadlineChoice = "contribution" | "net_sales" | "cash_received";

/** The pre-validated headline options per business type (HDL-02). PROPOSED list; the founder approved "about three". */
export const HEADLINE_OPTIONS: Readonly<Record<Basis, readonly HeadlineChoice[]>> = {
  order: ["contribution", "net_sales", "cash_received"],
  period: ["contribution", "cash_received"],
};

export type Display = "figure" | "partial_figure" | "estimate_figure" | "unavailable";
export interface CoverageBadge {
  readonly state: Availability;
  /** Share covered, in basis points, when the metric defines one; null otherwise. */
  readonly coverageBps: number | null;
  readonly summary: string;
  readonly missing: readonly string[];
}
export interface HeadlineView {
  readonly choice: HeadlineChoice;
  readonly metricId: string;
  readonly title: string;
  readonly value: Money | null;
  readonly display: Display;
  readonly badge: CoverageBadge; // required: the badge cannot be hidden (HDL-01)
  readonly evidenceIds: readonly string[];
  readonly approval: "CANDIDATE_UNAPPROVED";
  readonly unverifiedTag: "Unverified";
}
export interface EstimateView { readonly metricId: string; readonly title: string; readonly value: Money | null; readonly note: string }
export interface BusinessView {
  readonly businessId: string;
  readonly name: string;
  readonly basis: Basis;
  readonly currency: Currency;
  readonly headline: HeadlineView;
  readonly options: readonly HeadlineChoice[];
  /** Set when the requested headline was not on the allowed list; the default is shown instead. */
  readonly rejectedChoice: string | null;
  readonly estimates: readonly EstimateView[];
  readonly guidance: readonly string[];
}

const pct = (bps: number): string => `${bps % 100 === 0 ? bps / 100 : (bps / 100).toFixed(1)}%`;
const displayOf = (a: Availability): Display => a === "complete" ? "figure" : a === "partial" ? "partial_figure" : a === "estimate" ? "estimate_figure" : "unavailable";

function badge(r: MetricResult<unknown>, coverageBps: number | null, detail: string | null): CoverageBadge {
  const head = r.availability === "complete" ? "Complete" : r.availability === "partial" ? "Partial" : r.availability === "estimate" ? "Estimate" : "Unavailable";
  const cov = coverageBps === null ? "" : ` Coverage ${pct(coverageBps)}.`;
  const why = r.availability === "complete" ? "" : r.reason ? ` ${r.reason}.` : "";
  return { state: r.availability, coverageBps, summary: `${head}.${cov}${detail ? ` ${detail}` : ""}${why}`.replace(/\s+/g, " ").trim(), missing: r.coverage.missing };
}

const base = (choice: HeadlineChoice, metricId: string, title: string, r: MetricResult<unknown>, value: Money | null, bps: number | null, detail: string | null): HeadlineView => ({
  choice, metricId, title: r.availability === "partial" ? `${title} (partial)` : r.availability === "estimate" ? `${title} (estimate)` : title,
  value: r.availability === "unavailable" ? null : value, display: displayOf(r.availability), badge: badge(r, bps, detail), evidenceIds: r.inputs, approval: "CANDIDATE_UNAPPROVED", unverifiedTag: "Unverified",
});

export function netSalesHeadline(r: MetricResult<Money>): HeadlineView { return base("net_sales", r.metricId, "Net sales", r, r.value, null, null); }
export function cashHeadline(r: MetricResult<Money>): HeadlineView { return base("cash_received", r.metricId, "Cash received (payouts)", r, r.value, null, null); }
export function orderContributionHeadline(r: MetricResult<{ contribution: Money; ordersCovered: number; ordersTotal: number; coverageBps: number }>): HeadlineView {
  const v = r.value;
  return base("contribution", r.metricId, "Order contribution", r, v?.contribution ?? null, v?.coverageBps ?? null, v ? `${v.ordersCovered} of ${v.ordersTotal} orders fully costed.` : null);
}
export function periodContributionHeadline(r: MetricResult<PeriodContributionValue>): HeadlineView {
  const v = r.value;
  return base("contribution", r.metricId, "Period contribution", r, v?.contribution ?? null, v?.coverageBps ?? null, v ? `${v.sourcesPresent} of ${v.sourcesExpected} expected cost sources present.` : null);
}

export interface BusinessInput {
  readonly businessId: string;
  readonly name: string;
  readonly basis: Basis;
  readonly currency: Currency;
  readonly requestedChoice?: string;
  readonly orderRollup?: MetricResult<{ contribution: Money; ordersCovered: number; ordersTotal: number; coverageBps: number }>;
  readonly period?: MetricResult<PeriodContributionValue>;
  readonly netSales?: MetricResult<Money>;
  readonly payouts?: MetricResult<Money>;
  readonly listedSpread?: MetricResult<Money>;
}

function missingHeadline(choice: HeadlineChoice, title: string, why: string): HeadlineView {
  const r: MetricResult<null> = { metricId: "n/a", formulaVersion: "0.1.0-draft", approval: "CANDIDATE_UNAPPROVED", label: title, basis: "", value: null, availability: "unavailable", coverage: { present: [], missing: [why] }, reason: why, inputs: [] };
  return base(choice, "n/a", title, r, null, null, null);
}

export function buildBusinessView(i: BusinessInput): BusinessView {
  const options = HEADLINE_OPTIONS[i.basis];
  const asked = i.requestedChoice;
  const allowed = asked === undefined || (options as readonly string[]).includes(asked);
  const choice: HeadlineChoice = allowed && asked !== undefined ? (asked as HeadlineChoice) : "contribution";
  let headline: HeadlineView;
  if (choice === "net_sales") headline = i.netSales ? netSalesHeadline(i.netSales) : missingHeadline(choice, "Net sales", "no net sales result was computed");
  else if (choice === "cash_received") headline = i.payouts ? cashHeadline(i.payouts) : missingHeadline(choice, "Cash received (payouts)", "no payout source");
  else if (i.basis === "order") headline = i.orderRollup ? orderContributionHeadline(i.orderRollup) : missingHeadline(choice, "Order contribution", "no order contribution result was computed");
  else headline = i.period ? periodContributionHeadline(i.period) : missingHeadline(choice, "Period contribution", "no period contribution result was computed");

  const estimates: EstimateView[] = [];
  if (i.listedSpread) estimates.push({ metricId: i.listedSpread.metricId, title: "Supplier-listed spread (estimate), not your profit", value: i.listedSpread.value, note: "From listed prices, not actual supplier charges." });

  const guidance: string[] = [];
  if (choice === "contribution") guidance.push("Contribution is revenue less the variable costs we can see. It is not profit.");
  if (headline.display === "partial_figure" || headline.display === "unavailable") {
    guidance.push(headline.badge.missing.length ? `To complete this figure, add: ${headline.badge.missing.join("; ")}.` : "Some inputs are missing, so this figure is shown as partial.");
  }
  if (headline.display === "estimate_figure") guidance.push("This figure includes at least one estimate. Replace estimates with actual charges to make it complete.");
  return { businessId: i.businessId, name: i.name, basis: i.basis, currency: i.currency, headline, options, rejectedChoice: allowed ? null : `"${asked}" is not offered for this kind of business; showing the default`, estimates, guidance };
}

/* ---------------------------------------------------------------- portfolio roll-up (COV-03) */

export interface PortfolioView {
  readonly currency: Currency;
  readonly total: Money | null;
  readonly included: readonly string[];
  readonly excluded: readonly { readonly businessId: string; readonly name: string; readonly why: string }[];
  readonly badge: { readonly state: "complete" | "partial" | "unavailable"; readonly summary: string };
  readonly unverifiedTag: "Unverified";
}

/**
 * Sums the contribution headline only of businesses whose figure is complete (it met the coverage threshold) and is in the
 * portfolio currency. Every other business is listed with a reason and is never added as zero. Currencies are not converted.
 */
export function portfolioRollup(views: readonly BusinessView[], currency: Currency): PortfolioView {
  const included: string[] = [];
  const excluded: { businessId: string; name: string; why: string }[] = [];
  let total = money(0, currency);
  for (const v of views) {
    const h = v.headline;
    if (h.choice !== "contribution") { excluded.push({ businessId: v.businessId, name: v.name, why: "headline is not set to contribution" }); }
    else if (h.display !== "figure" || h.value === null) { excluded.push({ businessId: v.businessId, name: v.name, why: h.display === "unavailable" ? "unavailable" : h.display === "estimate_figure" ? "estimate only" : "partial: below the coverage threshold" }); }
    else if (h.value.currency !== currency) { excluded.push({ businessId: v.businessId, name: v.name, why: `${h.value.currency}: other currency, not converted` }); }
    else { total = add(total, h.value); included.push(v.businessId); }
  }
  const state = included.length === 0 ? "unavailable" : excluded.length === 0 ? "complete" : "partial";
  const summary = views.length === 0 ? "No businesses." : state === "complete" ? `All ${views.length} businesses fully covered.` : `${included.length} of ${views.length} businesses fully covered; ${excluded.length} listed as partial or unavailable and not added as zero.`;
  return { currency, total: included.length ? total : null, included, excluded, badge: { state, summary }, unverifiedTag: "Unverified" };
}

/* ---------------------------------------------------------------- evidence drill-down */

export interface EvidenceRow {
  readonly id: string;
  readonly source: "fact" | "supplier_charge" | "order_line";
  readonly kind: string;
  readonly sourceRow: number;
  readonly amount: Money | null;
  readonly occurredOn: string | null;
  readonly relatedTo: string | null;
}
/**
 * Traces the ids a result lists back to the source rows behind them. An id matches a fact or charge by its own id, and an
 * order id also brings in that order's supplier charges and lines. Ids that match nothing are returned in `notFound`, never
 * dropped silently. Rows carry ids, kinds, amounts and dates only: no payload and no personal data.
 */
export function traceEvidence(ids: readonly string[], src: { facts?: readonly Fact[]; charges?: readonly SupplierCharge[]; lines?: readonly (OrderLineRow)[] }): { rows: EvidenceRow[]; notFound: string[] } {
  const rows: EvidenceRow[] = [];
  const seen = new Set<string>();
  const push = (r: EvidenceRow) => { const k = `${r.source}|${r.id}|${r.sourceRow}`; if (!seen.has(k)) { seen.add(k); rows.push(r); } };
  const notFound: string[] = [];
  for (const id of new Set(ids)) {
    const before = rows.length, beforeSeen = seen.size;
    for (const f of src.facts ?? []) if (f.externalId === id) push({ id: f.externalId, source: "fact", kind: f.kind, sourceRow: f.sourceRow, amount: f.amount, occurredOn: f.occurredOn, relatedTo: f.relatedIds.join(";") || null });
    for (const c of src.charges ?? []) if (c.externalId === id || c.orderRef === id) push({ id: c.externalId, source: "supplier_charge", kind: c.kind, sourceRow: c.sourceRow, amount: c.amount, occurredOn: c.occurredOn, relatedTo: c.orderRef });
    for (const l of src.lines ?? []) if (l.orderRef === id) push({ id: l.lineRef, source: "order_line", kind: "order_line", sourceRow: l.sourceRow, amount: l.gross, occurredOn: null, relatedTo: l.orderRef });
    if (rows.length === before && seen.size === beforeSeen && !rows.some((r) => r.id === id || r.relatedTo === id)) notFound.push(id);
  }
  return { rows, notFound };
}
