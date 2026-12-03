-- Test database for supabase-all-rows. PostgREST runs with max-rows = 10.
-- The password below is for this throwaway local container only.

create role anon nologin;
create role authenticator noinherit login password 'local-test-only';
grant anon to authenticator;

-- 25 rows: more than the cap, so a plain read is cut off.
create table items (id int primary key, label text not null);
insert into items select g, 'item ' || g from generate_series(1, 25) g;

-- Exactly the cap: a complete result that looks like a cut-off one.
create table ten (id int primary key, label text not null);
insert into ten select g, 'ten ' || g from generate_series(1, 10) g;

create table empty (id int primary key, label text not null);

-- 25 rows whose planner statistics are never collected.
create table stale (id int primary key, label text not null) with (autovacuum_enabled = false);
insert into stale select g, 'stale ' || g from generate_series(1, 25) g;

-- 25 rows whose statistics say 5: analysed early, then grew. The planner's
-- estimate is lower than the number of rows a capped read returns.
create table grown (id int primary key, label text not null) with (autovacuum_enabled = false);
insert into grown select g, 'grown ' || g from generate_series(1, 5) g;
analyze grown;
insert into grown select g, 'grown ' || g from generate_series(6, 25) g;

create view items_view as select * from items;

create function list_items() returns setof items language sql stable as $$ select * from items $$;

-- Functions that write, or that do not return a list, to prove the guard never
-- changes what a call does.
create table calls (id int generated always as identity primary key, note text not null);

create function log_call(note text) returns setof items language sql volatile
  as $$ insert into calls (note) values (note); select * from items $$;

create function add_one(n int) returns int language sql immutable as $$ select n + 1 $$;

create function do_nothing() returns void language sql volatile
  as $$ insert into calls (note) values ('do_nothing') $$;

-- One JSON value that happens to be an array of 25 objects.
create function json_list() returns json language sql stable
  as $$ select json_agg(i order by i.id) from items i $$;

analyze items;
analyze ten;
analyze empty;

grant usage on schema public to anon;
grant select on all tables in schema public to anon;
grant insert on calls to anon;
grant execute on all functions in schema public to anon;
