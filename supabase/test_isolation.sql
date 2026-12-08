-- V2-11 : test d'isolation entre comptes. À rejouer avant chaque déploiement qui touche le stockage.
-- Crée 2 comptes fictifs, vérifie les accès croisés, puis annule tout (le message ERROR final est normal et contient les résultats).
do $$
declare
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  n int; r text := ''; ok boolean; ts timestamptz;
begin
  insert into auth.users (id, aud, role, email, instance_id) values
    (a, 'authenticated', 'authenticated', 'test-a@invalid.test', '00000000-0000-0000-0000-000000000000'),
    (b, 'authenticated', 'authenticated', 'test-b@invalid.test', '00000000-0000-0000-0000-000000000000');
  insert into public.user_data (user_id, biens) values (b, '"secret-B"');

  -- Connecté en tant que A
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform set_config('role', 'authenticated', true);

  insert into public.user_data (user_id, biens, updated_at) values (a, '"data-A"', '2000-01-01');
  select updated_at into ts from public.user_data where user_id = a;
  r := r || ' | 1. A écrit sa ligne: OK, updated_at forcé serveur: ' || (ts > '2020-01-01')::text;

  select count(*) into n from public.user_data;
  r := r || ' | 2. A voit ' || n || ' ligne(s) (attendu 1)';

  select count(*) into n from public.user_data where user_id = b;
  r := r || ' | 3. A lit B: ' || n || ' (attendu 0)';

  update public.user_data set biens = '"hack"' where user_id = b; get diagnostics n = row_count;
  r := r || ' | 4. A modifie B: ' || n || ' (attendu 0)';

  delete from public.user_data where user_id = b; get diagnostics n = row_count;
  r := r || ' | 5. A supprime B: ' || n || ' (attendu 0)';

  ok := false;
  begin insert into public.user_data (user_id, biens) values (b, '"fake"'); exception when others then ok := true; end;
  r := r || ' | 6. A écrit au nom de B refusé: ' || ok;

  ok := false;
  begin update public.user_data set user_id = b where user_id = a; exception when others then ok := true; end;
  r := r || ' | 7. A transfère sa ligne vers B refusé: ' || ok;

  -- Visiteur non connecté
  perform set_config('role', 'anon', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  ok := false;
  begin select count(*) into n from public.user_data; exception when insufficient_privilege then ok := true; end;
  r := r || ' | 8. Anonyme refusé: ' || ok;
  ok := false;
  begin perform public.delete_my_account(); exception when others then ok := true; end;
  r := r || ' | 9. Anonyme ne peut pas supprimer: ' || ok;

  -- A supprime son compte
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  perform public.delete_my_account();

  perform set_config('role', 'postgres', true);
  select count(*) into n from auth.users where id = a;
  r := r || ' | 10. Compte A supprimé: ' || (n = 0);
  select count(*) into n from public.user_data where user_id = a;
  r := r || ', données A supprimées: ' || (n = 0);
  select count(*) into n from auth.users where id = b;
  r := r || ', compte B intact: ' || (n = 1);
  select count(*) into n from public.user_data where user_id = b and biens = '"secret-B"';
  r := r || ', données B intactes: ' || (n = 1);

  raise exception 'RESULTATS (tout est annulé) %', r;
end $$;
