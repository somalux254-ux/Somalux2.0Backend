-- Let content admins choose up to ten books for the Recent section.
alter table public.books
  add column if not exists is_recent boolean not null default false;

create index if not exists books_recent_created_at_idx
  on public.books (created_at desc)
  where is_recent = true;

do $$
begin
  if not exists (
    select 1
    from public.books
    where is_recent = true
  ) then
    update public.books
    set is_recent = true
    where id in (
      select id
      from public.books
      order by created_at desc nulls last
      limit 10
    );
  end if;
end $$;

comment on column public.books.is_recent is
  'Whether admins selected this book for the Recent section.';