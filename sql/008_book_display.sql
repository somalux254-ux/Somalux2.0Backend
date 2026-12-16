-- Allow content admins to choose the books shown in the home carousel.
alter table public.books
  add column if not exists is_carousel_featured boolean not null default false;

create index if not exists books_carousel_featured_created_at_idx
  on public.books (created_at desc)
  where is_carousel_featured = true;

do $$
begin
  if not exists (
    select 1
    from public.books
    where is_carousel_featured = true
  ) then
    update public.books
    set is_carousel_featured = true
    where id in (
      select id
      from public.books
      order by created_at desc
      limit 8
    );
  end if;
end $$;

comment on column public.books.is_carousel_featured is
  'Whether admins selected this book for the home carousel.';