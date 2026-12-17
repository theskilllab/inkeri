-- A page store as Inkeri 0.1.0 builds 1 to 5 made it (layout 1).
create table pages (
    note_id      text primary key,
    source       text not null,
    journal_date text unique,
    created_at   integer not null,
    updated_at   integer not null
);

create table dirty_notes (
    note_id text primary key
);

create table pages_idx (
    note_id      text primary key,
    title        text not null,
    title_key    text not null,
    folder       text
);
create index pages_idx_by_title on pages_idx (title_key);

create table headings_idx (
    note_id        text not null,
    pos            integer not null,
    level          integer not null,
    keyword        text,
    todo_state     text,
    priority       text,
    title          text not null,
    tags           text not null,
    scheduled_date text,
    scheduled_time text,
    scheduled_repeat text,
    deadline_date  text,
    deadline_time  text,
    deadline_repeat  text,
    closed_date    text,
    closed_time    text,
    primary key (note_id, pos)
);
create index headings_idx_scheduled
    on headings_idx (scheduled_date) where scheduled_date is not null;
create index headings_idx_deadline
    on headings_idx (deadline_date) where deadline_date is not null;
create index headings_idx_open
    on headings_idx (note_id) where todo_state = 'open';

create table links_idx (
    src_note_id     text not null,
    src_heading_pos integer,
    kind            text not null,
    target          text not null,
    target_key      text,
    description     text
);
create index links_idx_by_src on links_idx (src_note_id);
create index links_idx_by_target on links_idx (kind, target_key);

create table ids_idx (
    id_value     text not null,
    note_id      text not null,
    heading_pos  integer
);
create index ids_idx_by_value on ids_idx (id_value);
create index ids_idx_by_note on ids_idx (note_id);

create virtual table search_idx using fts5(
    title, body,
    note_id unindexed, heading_pos unindexed
);

create trigger pages_index_insert after insert on pages
begin
    insert into dirty_notes (note_id) values (new.note_id) on conflict (note_id) do nothing;
end;

create trigger pages_index_update after update of source on pages
when old.source is not new.source
begin
    insert into dirty_notes (note_id) values (new.note_id) on conflict (note_id) do nothing;
end;

create trigger pages_index_delete after delete on pages
begin
    insert into dirty_notes (note_id) values (old.note_id) on conflict (note_id) do nothing;
end;

insert into pages values
    ('11111111-1111-4111-8111-111111111111', '#+TITLE: Beds
* Sowing
On <2026-12-20 Sun> we sow.
', null, 100, 400),
    ('22222222-2222-4222-8222-222222222222', '#+TITLE: 2026-12-16
* TODO Weed
SCHEDULED: <2026-12-18 Fri>
', '2026-12-16', 300, 300);
-- The second page was indexed, the first was still waiting for it.
delete from dirty_notes where note_id like '2%';
insert into pages_idx values ('22222222-2222-4222-8222-222222222222', '2026-12-16', '2026-12-16', null);
insert into headings_idx (note_id, pos, level, keyword, todo_state, title, tags, scheduled_date)
    values ('22222222-2222-4222-8222-222222222222', 0, 1, 'TODO', 'open', 'Weed', '', '2026-12-18');
pragma user_version = 1;
