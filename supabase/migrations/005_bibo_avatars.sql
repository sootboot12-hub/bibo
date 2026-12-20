-- bibo.run — Public Square Avatar Storage Bucket (`bibo-avatars`)
-- Allows instant profile picture changes directly from the full-screen map UI.
-- Strict size limit (512 KB) and image MIME allowlist.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'bibo-avatars',
  'bibo-avatars',
  true,
  524288,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set
  public = true,
  file_size_limit = 524288,
  allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

drop policy if exists "bibo_avatars_public_read" on storage.objects;
create policy "bibo_avatars_public_read"
  on storage.objects
  for select
  to anon, authenticated
  using (bucket_id = 'bibo-avatars');

drop policy if exists "bibo_avatars_public_insert" on storage.objects;
create policy "bibo_avatars_public_insert"
  on storage.objects
  for insert
  to anon, authenticated
  with check (bucket_id = 'bibo-avatars');
