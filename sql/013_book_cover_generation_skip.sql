alter table public.books
  add column if not exists cover_generation_skipped boolean not null default false;