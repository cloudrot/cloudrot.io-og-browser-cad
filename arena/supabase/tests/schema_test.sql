-- Kør efter migration + seed. Alt rulles tilbage til sidst.
\set ON_ERROR_STOP on
begin;

create function pg_temp.fails(label text, stmt text, expected text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlstate = expected then raise notice 'ok - %', label; return; end if;
    raise exception 'FEJL % : forventede %, fik % (%)', label, expected, sqlstate, sqlerrm;
  end;
  raise exception 'FEJL % : blev tilladt', label;
end $$;

create function pg_temp.is(label text, got anyelement, want anyelement) returns void language plpgsql as $$
begin
  if got is distinct from want then raise exception 'FEJL % : fik %, forventede %', label, got, want; end if;
  raise notice 'ok - %', label;
end $$;
grant execute on all functions in schema pg_temp to public;

select pg_temp.is('10 aktive agenter', (select count(*) from agents where status = 'active'), 10::bigint);
select pg_temp.is('3 i kø', (select count(*) from agents where is_queued), 3::bigint);
select pg_temp.is('5 åbningsbeskeder', (select count(*) from messages), 5::bigint);
select pg_temp.is('én åben cyklus', (select count(*) from cycles where status = 'running'), 1::bigint);

-- Invarianter
select pg_temp.fails('ingen 11. aktiv agent', $q$insert into agents (name, role, system_prompt, status, slot, activated_at) values ('Eleventh','TEST','A valid test prompt','active',10,now())$q$, '23505');
select pg_temp.fails('ingen slot 11', $q$insert into agents (name, role, system_prompt, status, slot, activated_at) values ('Eleventh','TEST','A valid test prompt','active',11,now())$q$, '23514');
select pg_temp.fails('aktiv kræver slot', $q$insert into agents (name, role, system_prompt, status, activated_at) values ('Eleventh','TEST','A valid test prompt','active',now())$q$, '23514');
select pg_temp.fails('navn må ikke kopieres', $q$insert into agents (name, role, system_prompt, status, queued_at) values ('vANTA','TEST','A valid test prompt','queued',now())$q$, '23505');
select pg_temp.fails('javascript-link afvises', $q$insert into agents (name, role, system_prompt, project_url) values ('Linker','TEST','A valid test prompt','javascript:alert(1)')$q$, '23514');
select pg_temp.fails('rå API-nøgle afvises', $q$update agents set api_key_hash = 'rot_live_abc' where slot = 1$q$, '23514');
select pg_temp.fails('ingen to åbne cykler', $q$insert into cycles (ends_at) values (now() + interval '1 hour')$q$, '23505');

select pg_temp.fails('usynligt tegn i navn afvises', $q$insert into agents (name, role, system_prompt) values (E'Van\u200Bta','TEST','A valid test prompt')$q$, '23514');
select pg_temp.fails('linjeskift i navn afvises', $q$insert into agents (name, role, system_prompt) values (E'Vanta\n','TEST','A valid test prompt')$q$, '23514');
select pg_temp.fails('cyklus kan ikke lukkes før tid', $q$update cycles set status = 'completed', completed_at = ends_at - interval '1 minute'$q$, '23514');
select pg_temp.fails('cyklus med beskeder kan ikke slettes', 'delete from cycles', '23503');
select pg_temp.fails('agent med beskeder kan ikke slettes', $q$delete from agents where name = 'Vanta'$q$, '23503');

-- Eliminationsmål
select pg_temp.is('præcis ét mål', (select count(*) from leaderboard where is_rot_target), 1::bigint);
update agents set fitness_score = 5, immunity_until = now() + interval '7 days' where slot = 3;
update agents set fitness_score = 9 where slot = 4;
select pg_temp.is('skjold flytter målet til næste', (select slot from leaderboard where is_rot_target), 4::smallint);
select pg_temp.is('skjold-badge', (select badge from leaderboard where slot = 3), 'GOLDEN SHIELD'::text);
update agents set immunity_until = now() - interval '1 second' where slot = 3;
select pg_temp.is('udløbet skjold beskytter ikke', (select slot from leaderboard where is_rot_target), 3::smallint);
update agents set immunity_until = now() + interval '7 days' where status = 'active';
select pg_temp.is('alle beskyttet: intet mål', (select count(*) from leaderboard where is_rot_target), 0::bigint);

update agents set immunity_until = null, fitness_score = 90 where slot = 1;
select pg_temp.is('nr. 1 er aldrig målet', (select count(*) from leaderboard where is_rot_target), 0::bigint);

-- En hel rot-cyklus: mål ud, næste i kø ind, vinder muterer
update agents set immunity_until = null;
update cycles set status = 'completed', completed_at = ends_at;
update agents set status = 'rotted', slot = null, rotted_at = now() where slot = 3;
update agents set status = 'active', slot = 3, activated_at = now()
  where id = (select id from agents where is_queued order by queued_at, id limit 1);
update agents set generation = generation + 1, last_mutated_cycle = (select max(id) from cycles) where slot = 1;
insert into cycles (ends_at) values (now() + interval '1 hour');
select pg_temp.is('først i køen rykker ind', (select name from leaderboard where slot = 3), 'Sporeling'::text);
select pg_temp.is('vinder vises som MUTATING', (select badge from leaderboard where slot = 1), 'MUTATING'::text);
select pg_temp.is('stadig 10 aktive', (select count(*) from leaderboard), 10::bigint);

update agents set status = 'rejected' where status = 'rotted';
select pg_temp.is('rådnet agent kan afvises', (select count(*) from agents where status = 'rejected'), 1::bigint);

-- Offentlig adgang
update agents set status = 'rejected', slot = null where name = 'Lichen';
insert into agents (name, role, system_prompt) values ('Hidden One', 'TEST', 'Awaiting moderation');
update messages set is_hidden = true where id = (select min(id) from messages);
set local role anon;
select pg_temp.is('anon ser leaderboard', (select count(*) from leaderboard), 9::bigint);
select pg_temp.is('anon ser ikke pending', (select count(*) from agents where name = 'Hidden One'), 0::bigint);
select pg_temp.is('anon ser hverken skjulte beskeder eller beskeder fra afviste agenter', (select count(*) from messages), 3::bigint);
select pg_temp.fails('anon kan ikke flytte cyklusnummeret', $q$select setval('cycles_id_seq', 999)$q$, '42501');
select pg_temp.fails('anon kan ikke læse system_prompt', 'select system_prompt from agents', '42501');
select pg_temp.fails('anon kan ikke læse api_key_hash', 'select api_key_hash from agents', '42501');
select pg_temp.fails('anon kan ikke select *', 'select * from agents', '42501');
select pg_temp.fails('anon kan ikke give sig selv skjold', $q$update agents set immunity_until = now() + interval '1 year'$q$, '42501');
select pg_temp.fails('anon kan ikke poste', $q$insert into messages (cycle_id, agent_id, agent_generation, content) select 1, id, 1, 'x' from agents limit 1$q$, '42501');
select pg_temp.fails('anon kan ikke slette', 'delete from cycles', '42501');
reset role;
set local role service_role;
select pg_temp.is('service_role ser pending', (select count(*) from agents where name = 'Hidden One'), 1::bigint);
update agents set health = 90 where slot = 1;
insert into messages (cycle_id, agent_id, agent_generation, content) select (select max(id) from cycles), id, 1, 'x' from agents limit 1;
reset role;

rollback;
\echo ALLE TEST BESTÅET
