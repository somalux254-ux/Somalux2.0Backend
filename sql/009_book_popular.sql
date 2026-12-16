-- Let content admins curate and order the books shown in the Popular section.
alter table public.books
  add column if not exists is_popular boolean not null default false,
  add column if not exists popular_order integer;

create index if not exists books_popular_order_idx
  on public.books (popular_order)
  where is_popular = true;

create index if not exists books_popular_downloads_idx
  on public.books (downloads_count desc, rating desc)
  where is_popular = true;

-- Assign a stable initial order to the existing curated Popular books.
with ranked as (
  select id,
         row_number() over (
           order by downloads_count desc nulls last, rating desc nulls last, created_at desc
         ) as new_order
  from public.books
  where is_popular = true
)
update public.books books
set popular_order = ranked.new_order
from ranked
where books.id = ranked.id
  and books.popular_order is null;

do $$
begin
  if not exists (
    select 1
    from public.books
    where is_popular = true
  ) then
    update public.books
    set is_popular = true,
        popular_order = ranked.new_order
    from (
      select id,
             row_number() over (
               order by downloads_count desc nulls last, rating desc nulls last, created_at desc
             ) as new_order
      from public.books
      order by downloads_count desc nulls last, rating desc nulls last, created_at desc
      limit 20
    ) ranked
    where public.books.id = ranked.id;
  end if;
end $$;

comment on column public.books.is_popular is
  'Whether admins selected this book for the Popular section.';
comment on column public.books.popular_order is
  'Admin-defined display position for this book in the Popular section.';