import { describe, expect, it } from "vitest";
import { money } from "./money";
import { periodContribution, type PeriodRecord } from "./period";
import { buildBusinessView, HEADLINE_OPTIONS, portfolioRollup, traceEvidence } from "./view";

const usd = (c: number) => money(c, "USD");
const p = { from: "2026-03-01", to: "2026-03-31" };
const rec = (id: string, kind: PeriodRecord["kind"], source: string | null, cents: number): PeriodRecord => ({ id, kind, source, amount: usd(cents), occurredOn: "2026-03-10" });
const recs = [rec("R1", "revenue", null, 100000), rec("C1", "cost", "rent", 30000), rec("C2", "cost", "supplies", 10000)];
const full = periodContribution({ currency: "USD", period: p, records: recs, expectedCostSources: ["rent", "supplies"] });
const part = periodContribution({ currency: "USD", period: p, records: recs, expectedCostSources: ["rent", "supplies", "insurance"] });
const view = (id: string, period: typeof full, extra: object = {}) => buildBusinessView({ businessId: id, name: id, basis: "period", currency: "USD", period, ...extra });

describe("screen data contract", () => {
  it("every headline carries a badge and the Unverified tag (COV-01, HDL-01)", () => {
    for (const r of [full, part]) {
      const h = view("a", r).headline;
      expect(h.badge.summary.length).toBeGreaterThan(0);
      expect(h.unverifiedTag).toBe("Unverified");
      expect(h.approval).toBe("CANDIDATE_UNAPPROVED");
    }
  });
  it("partial shows coverage and the missing source, never zero (COV-02, COV-04)", () => {
    const h = view("a", part).headline;
    expect(h.display).toBe("partial_figure");
    expect(h.badge.summary).toMatch(/2 of 3 expected cost sources/);
    expect(h.badge.missing.join()).toMatch(/insurance/);
    expect(h.title).toMatch(/partial/);
    expect(view("a", part).guidance.join(" ")).toMatch(/insurance/);
  });
  it("complete reads as a plain figure", () => {
    const h = view("a", full).headline;
    expect(h.display).toBe("figure");
    expect(h.value?.cents).toBe(60000);
  });
  it("a choice outside the list is refused and the default shows (HDL-02)", () => {
    const v = view("a", full, { requestedChoice: "net_profit" });
    expect(v.headline.choice).toBe("contribution");
    expect(v.rejectedChoice).toMatch(/net_profit/);
    expect(HEADLINE_OPTIONS.period).not.toContain("net_sales");
    expect(view("a", full, { requestedChoice: "net_sales" }).rejectedChoice).not.toBeNull();
  });
  it("a requested headline with no computed result is unavailable with a null value", () => {
    const v = buildBusinessView({ businessId: "o", name: "o", basis: "order", currency: "USD", requestedChoice: "net_sales" });
    expect(v.headline.display).toBe("unavailable");
    expect(v.headline.value).toBeNull();
  });
  it("estimates are labelled and kept apart from the headline", () => {
    const spread = { metricId: "POD.LISTED_SPREAD", formulaVersion: "0.1.0-draft", approval: "CANDIDATE_UNAPPROVED", label: "x not profit", basis: "", value: usd(900), availability: "estimate", coverage: { present: [], missing: [] }, reason: null, inputs: [] } as never;
    const v = view("a", full, { listedSpread: spread });
    expect(v.estimates[0]!.title).toMatch(/estimate.*not your profit/);
    expect(v.headline.value?.cents).toBe(60000);
  });
  it("portfolio sums only complete businesses and lists the rest, never as zero (COV-03)", () => {
    const r = portfolioRollup([view("A", full), view("B", part)], "USD");
    expect(r.total?.cents).toBe(60000);
    expect(r.included).toEqual(["A"]);
    expect(r.excluded[0]).toMatchObject({ businessId: "B" });
    expect(r.badge.state).toBe("partial");
    expect(portfolioRollup([view("B", part)], "USD").total).toBeNull();
    expect(portfolioRollup([view("A", full), view("C", full)], "USD").badge.state).toBe("complete");
  });
  it("other-currency businesses are listed, not converted", () => {
    const eur = periodContribution({ currency: "EUR", period: p, records: recs.map((x) => ({ ...x, amount: x.amount && money(x.amount.cents, "EUR") })), expectedCostSources: ["rent", "supplies"] });
    const v = buildBusinessView({ businessId: "E", name: "E", basis: "period", currency: "EUR", period: eur });
    const r = portfolioRollup([v], "USD");
    expect(r.total).toBeNull();
    expect(r.excluded[0]!.why).toMatch(/not converted/);
  });
  it("no user-facing text calls a result profit, except the 'not profit' disclaimers", () => {
    const views = [view("a", full), view("b", part), view("c", full, { requestedChoice: "margin" })];
    const text = JSON.stringify([views, portfolioRollup(views, "USD")]).replace(/not (your )?profit/gi, "");
    expect(text).not.toMatch(/profit/i);
  });
  it("traceEvidence returns rows and lists unknown ids", () => {
    const t = traceEvidence(["S1", "NOPE"], { charges: [{ kind: "production", externalId: "S1", orderRef: "O1", amount: usd(2045), occurredOn: null, sourceRow: 2 } as never] });
    expect(t.rows).toHaveLength(1);
    expect(t.notFound).toEqual(["NOPE"]);
  });
});
