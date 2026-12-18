-- Let admins choose exactly up to 25 category sectors for the sector shelf.
create table if not exists public.category_sector_picks (
  category_id uuid not null references public.categories(id) on delete cascade,
  display_order integer not null check (display_order between 1 and 25),
  created_at timestamptz not null default now(),
  primary key (category_id)
);

create index if not exists category_sector_picks_order_idx
  on public.category_sector_picks (display_order);

alter table public.category_sector_picks enable row level security;

drop policy if exists category_sector_picks_public_read on public.category_sector_picks;
create policy category_sector_picks_public_read
  on public.category_sector_picks
  for select
  using (true);

drop policy if exists category_sector_picks_content_admin_write on public.category_sector_picks;
create policy category_sector_picks_content_admin_write
  on public.category_sector_picks
  for all
  using (public.is_content_admin())
  with check (public.is_content_admin());

comment on table public.category_sector_picks is
  'Admin-selected sectors shown in the sector shelf. Maximum 25 sectors.';

-- Upgrade existing installations from the original 10-sector check constraint.
alter table public.category_sector_picks
  drop constraint if exists category_sector_picks_display_order_check;
alter table public.category_sector_picks
  add constraint category_sector_picks_display_order_check
  check (display_order between 1 and 25);

-- Reordering sectors updates several rows in sequence; keeping display_order unique
-- can cause transient duplicate-key failures during swaps. Sector replacement is
-- performed explicitly by the admin UI instead.
alter table public.category_sector_picks
  drop constraint if exists category_sector_picks_display_order_key;
