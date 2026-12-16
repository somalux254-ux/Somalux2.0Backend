-- Let admins choose exactly up to ten category sectors for the sector shelf.
create table if not exists public.category_sector_picks (
  category_id uuid not null references public.categories(id) on delete cascade,
  display_order integer not null check (display_order between 1 and 10),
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
  'Admin-selected sectors shown in the sector shelf. Maximum ten sectors.';

-- Reordering sectors updates several rows in sequence; keeping display_order unique
-- can cause transient duplicate-key failures during swaps. Sector replacement is
-- performed explicitly by the admin UI instead.
alter table public.category_sector_picks
  drop constraint if exists category_sector_picks_display_order_key;
