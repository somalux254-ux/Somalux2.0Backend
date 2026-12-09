insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'somalux-ota',
  'somalux-ota',
  true,
  52428800,
  array['application/zip', 'application/json']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'storage'
      and tablename = 'objects'
      and policyname = 'somalux_ota_public_read'
  ) then
    create policy "somalux_ota_public_read"
    on storage.objects
    for select
    to anon, authenticated
    using (bucket_id = 'somalux-ota');
  end if;
end $$;