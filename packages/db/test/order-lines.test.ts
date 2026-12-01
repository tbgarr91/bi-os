/** Order-line storage: same security and integrity rules as the other evidence tables. Synthetic data only. */
import { beforeAll, describe, expect, it } from "vitest";
import { admin, asUser, buildWorld, denied, type World } from "./helpers";

let w: World;
const hex = (c: string) => c.repeat(64);

async function importLine(user: string, ws: string, entity: string, opts: { qty?: number; amount?: number | null; currency?: string | null; ident?: string; bare?: boolean } = {}) {
  return asUser(user, async (c) => {
    const ds = (await c.query("insert into public.source_datasets (workspace_id, entity_id, name, source_kind, created_by) values ($1,$2,'Synthetic lines','csv',$3) returning id", [ws, entity, user])).rows[0].id;
    const b = (await c.query("insert into public.ingestion_batches (workspace_id, entity_id, dataset_id, file_sha256, rows_read, rows_added, rows_unchanged, rows_revised, rows_flagged, created_by) values ($1,$2,$3,$4,1,1,0,0,0,$5) returning id", [ws, entity, ds, hex("e"), user])).rows[0].id;
    const r = (await c.query("insert into public.source_records (workspace_id, entity_id, dataset_id, batch_id, identity, content_sha256, payload, source_row) values ($1,$2,$3,$4,$5,$6,'{\"order\":\"O1\"}',1) returning id", [ws, entity, ds, b, opts.ident ?? "line:O1:L1", hex("f")])).rows[0].id;
    if (opts.bare) return r as string;
    const amount = opts.amount === undefined ? 3000 : opts.amount;
    await c.query("insert into public.order_lines (workspace_id, entity_id, source_record_id, order_ref, line_ref, sku, quantity, gross_amount_cents, currency) values ($1,$2,$3,'O1','L1','TEE-S',$4,$5,$6)", [ws, entity, r, opts.qty ?? 1, amount, opts.currency === undefined ? "USD" : opts.currency]);
    return r as string;
  });
}
const count = (user: string | null, sql: string, args: unknown[] = []) => asUser(user, async (c) => (await c.query(sql, args)).rowCount as number);

let r1: string, r2: string;
beforeAll(async () => {
  w = await buildWorld();
  r1 = await importLine(w.accountant, w.A, w.E1);
  r2 = await importLine(w.owner, w.A, w.E2);
  await importLine(w.ownerB, w.B, w.EB);
});

describe("order_lines access", () => {
  it("accountant scoped to entity One reads only entity One; owner reads both", async () => {
    const rows = await asUser(w.accountant, async (c) => (await c.query("select entity_id from public.order_lines")).rows);
    expect(new Set(rows.map((r) => r.entity_id))).toEqual(new Set([w.E1]));
    expect(await count(w.owner, "select 1 from public.order_lines where workspace_id=$1", [w.A])).toBe(2);
    expect(await count(w.ownerB, "select 1 from public.order_lines where workspace_id=$1", [w.A])).toBe(0);
  });
  it("accountant cannot import into entity Two; viewer, outsider and anon see and write nothing", async () => {
    await denied(importLine(w.accountant, w.A, w.E2, { ident: "x" }));
    await denied(importLine(w.viewer, w.A, w.E1, { ident: "v" }));
    await denied(importLine(w.outsider, w.A, w.E1, { ident: "o" }));
    expect(await count(w.viewer, "select 1 from public.order_lines")).toBe(0);
    expect(await count(w.outsider, "select 1 from public.order_lines")).toBe(0);
    await denied(asUser(null, (c) => c.query("select 1 from public.order_lines")));
  });
});

describe("order_lines integrity", () => {
  it("cannot point at another workspace's or entity's source record", async () => {
    const bare = await importLine(w.owner, w.A, w.E1, { bare: true, ident: "line:bare" });
    const ins = "insert into public.order_lines (workspace_id, entity_id, source_record_id, order_ref, line_ref, sku, quantity) values ($1,$2,$3,'O1','L1','S',1)";
    await denied(asUser(w.ownerB, (c) => c.query(ins, [w.B, w.EB, bare])), ["23503"]);
    await denied(asUser(w.owner, (c) => c.query(ins, [w.A, w.E2, bare])), ["23503"]);
  });
  it("unknown price is NULL, a price needs a currency, quantity must be at least 1", async () => {
    const r = await importLine(w.owner, w.A, w.E2, { amount: null, currency: null, ident: "line:unknown" });
    expect((await admin((x) => x.query("select gross_amount_cents from public.order_lines where source_record_id=$1", [r]))).rows[0].gross_amount_cents).toBeNull();
    await denied(importLine(w.owner, w.A, w.E2, { currency: null, ident: "line:nocur" }), ["23514"]);
    await denied(importLine(w.owner, w.A, w.E2, { qty: 0, ident: "line:q0" }), ["23514"]);
  });
  it("is append-only for every role, even for statements that match nothing", async () => {
    await denied(asUser(w.owner, (c) => c.query("update public.order_lines set quantity=9")), ["42501"]);
    await denied(asUser(w.owner, (c) => c.query("delete from public.order_lines")), ["42501"]);
    await denied(admin((c) => c.query("update public.order_lines set quantity=9 where false")), ["42501"]);
    await denied(admin((c) => c.query("truncate public.order_lines")), ["42501"]);
    expect(r1 && r2).toBeTruthy();
  });
  it("API roles have only select plus column-level insert; anon has nothing", async () => {
    const t = (await admin((c) => c.query("select grantee, privilege_type from information_schema.role_table_grants where table_schema='public' and table_name='order_lines' and grantee in ('anon','authenticated','public')"))).rows;
    expect(t).toEqual([{ grantee: "authenticated", privilege_type: "SELECT" }]);
    const anon = (await admin((c) => c.query("select 1 from information_schema.column_privileges where table_schema='public' and table_name='order_lines' and grantee in ('anon','public') and privilege_type<>'REFERENCES'"))).rowCount;
    expect(anon).toBe(0);
    const ins = (await admin((c) => c.query("select column_name from information_schema.column_privileges where table_schema='public' and table_name='order_lines' and grantee='authenticated' and privilege_type='INSERT'"))).rows.map((r) => r.column_name);
    expect(ins).not.toContain("id");
    expect(ins).not.toContain("created_at");
  });
});
