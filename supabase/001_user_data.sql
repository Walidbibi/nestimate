-- Nestimate V2 — stockage des données utilisateur (V2-03, V2-09, V2-11)
-- Une ligne par utilisateur : les 3 jeux de données localStorage, stockés tels quels (JSON V1).
-- À rejouer dans : Supabase > SQL Editor (idempotent).

create table if not exists public.user_data (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  profiles   jsonb,
  credits    jsonb,
  biens      jsonb,
  updated_at timestamptz not null default now()
);

-- V2-11 : isolation stricte. Chaque compte ne voit et ne modifie que sa ligne ; aucun accès anonyme.
alter table public.user_data enable row level security;
revoke all on public.user_data from anon;
grant select, insert, update, delete on public.user_data to authenticated;

drop policy if exists "user_data_select_own" on public.user_data;
drop policy if exists "user_data_insert_own" on public.user_data;
drop policy if exists "user_data_update_own" on public.user_data;
drop policy if exists "user_data_delete_own" on public.user_data;

create policy "user_data_select_own" on public.user_data
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "user_data_insert_own" on public.user_data
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "user_data_update_own" on public.user_data
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "user_data_delete_own" on public.user_data
  for delete to authenticated using ((select auth.uid()) = user_id);

-- V2-07 : « la dernière sauvegarde gagne ». updated_at est fixé par le serveur, jamais par le client.
create or replace function public.user_data_touch()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists user_data_touch on public.user_data;
create trigger user_data_touch before insert or update on public.user_data
  for each row execute function public.user_data_touch();

-- V2-09 : suppression du compte par l'utilisateur lui-même. Ne peut viser que le compte connecté.
-- La ligne user_data part avec (on delete cascade).
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not authenticated';
  end if;
  delete from auth.users where id = uid;
end $$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
