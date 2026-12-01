-- 0005: order lines, and optional line / shipment links on supplier charges (decision P-2).
-- Same rules as the other evidence tables: append-only, integer cents with a currency, unknown price is NULL (never 0),
-- every row traces to its source record, access follows source_data.read / source_data.import. SKU is a product
-- reference, not personal data.
alter table public.supplier_charges
  add column line_ref text check (line_ref is null or length(line_ref) between 1 and 200),
  add column shipment_ref text check (shipment_ref is null or length(shipment_ref) between 1 and 200);
grant insert (line_ref, shipment_ref) on public.supplier_charges to authenticated;

create table public.order_lines (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  entity_id uuid not null,
  source_record_id uuid not null,
  order_ref text not null check (length(order_ref) between 1 and 200),
  line_ref text not null check (length(line_ref) between 1 and 200),
  sku text not null check (length(sku) between 1 and 200),
  quantity integer not null check (quantity >= 1),
  gross_amount_cents bigint,            -- NULL = unknown. Never defaulted to zero.
  currency text check (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now(),
  check (gross_amount_cents is null or currency is not null),
  unique (workspace_id, source_record_id),
  foreign key (workspace_id, source_record_id, entity_id) references public.source_records (workspace_id, id, entity_id)
);

create trigger order_lines_append_only before update or delete or truncate on public.order_lines
  for each statement execute function private.forbid_evidence_change();

alter table public.order_lines enable row level security;
create policy order_lines_select on public.order_lines for select to authenticated
  using (private.has_permission(workspace_id, 'source_data.read', entity_id));
create policy order_lines_insert on public.order_lines for insert to authenticated
  with check (private.has_permission(workspace_id, 'source_data.import', entity_id));

revoke all on public.order_lines from public, anon, authenticated;
grant select on public.order_lines to authenticated;
grant insert (workspace_id, entity_id, source_record_id, order_ref, line_ref, sku, quantity, gross_amount_cents, currency) on public.order_lines to authenticated;
