-- Let content admins choose the first twenty books in each category shelf.
create table if not exists public.category_book_picks (
  category_id uuid not null references public.categories(id) on delete cascade,
  book_id uuid not null references public.books(id) on delete cascade,
  display_order integer not null check (display_order between 1 and 20),
  created_at timestamptz not null default now(),
  primary key (category_id, book_id),
  unique (category_id, display_order)
);

create index if not exists category_book_picks_order_idx
  on public.category_book_picks (category_id, display_order);

alter table public.category_book_picks enable row level security;

drop policy if exists category_book_picks_public_read on public.category_book_picks;
create policy category_book_picks_public_read
  on public.category_book_picks
  for select
  using (true);

drop policy if exists category_book_picks_content_admin_write on public.category_book_picks;
create policy category_book_picks_content_admin_write
  on public.category_book_picks
  for all
  using (public.is_content_admin())
  with check (public.is_content_admin());

comment on table public.category_book_picks is
  'Admin-selected books pinned to the beginning of each category shelf.';