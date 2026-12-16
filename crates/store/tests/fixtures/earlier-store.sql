-- A store as the app wrote it before the layout had a version, with made-up
-- pages. Its tables were meant for a sync server that no longer exists.
CREATE TABLE notes (
    note_id          text primary key,
    title            text not null,
    base_version_id  text,
    base_source      text not null,
    local_source     text not null,
    server_source    text not null,
    updated_at       integer not null
, workspace_id text, kind text not null default 'page', journal_date text, created_at integer);
CREATE TABLE queued_writes (
    id               integer primary key,
    note_id          text not null,
    client_write_id  text,
    base_version_id  text,
    source           text not null,
    enqueued_at      integer not null,
    attempts         integer not null,
    state            text not null,
    last_error       text,
    claimed_at       integer
);
CREATE TABLE conflicts (
    id                integer primary key autoincrement,
    note_id           text not null,
    base_version_id   text,
    remote_version_id text not null,
    remote_source     text not null,
    merged_source     text not null,
    conflicts_json    text not null,
    created_at        integer not null
);
CREATE TABLE meta (
    key   text primary key,
    value text not null
);
CREATE TABLE change_cursors (
    remote       text not null,
    workspace_id text not null,
    cursor       integer not null,
    primary key (remote, workspace_id)
);
CREATE TABLE stale_notes (
    note_id text primary key
);
CREATE TABLE pending_creates (
    client_write_id text primary key,
    title           text not null,
    source          text not null,
    created_at      integer not null
);
CREATE TABLE page_creates (
    note_id      text primary key,
    source       text not null,
    kind         text not null default 'page',
    journal_date text,
    created_at   integer not null
);
CREATE TABLE dirty_notes (
    note_id text primary key
);
CREATE TABLE pages_idx (
    note_id      text primary key,
    workspace_id text not null,
    title        text not null,
    title_key    text not null,
    folder       text
);
CREATE TABLE headings_idx (
    workspace_id   text not null,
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
CREATE TABLE links_idx (
    workspace_id    text not null,
    src_note_id     text not null,
    src_heading_pos integer,
    kind            text not null,
    target          text not null,
    target_key      text,
    description     text
);
CREATE TABLE ids_idx (
    workspace_id text not null,
    id_value     text not null,
    note_id      text not null,
    heading_pos  integer
);
CREATE VIRTUAL TABLE search_idx using fts5(
    title, body,
    workspace_id unindexed, note_id unindexed, heading_pos unindexed
);
CREATE INDEX queued_writes_by_note on queued_writes (note_id);
CREATE INDEX pages_idx_by_title on pages_idx (workspace_id, title_key);
CREATE INDEX headings_idx_scheduled
    on headings_idx (workspace_id, scheduled_date) where scheduled_date is not null;
CREATE INDEX headings_idx_deadline
    on headings_idx (workspace_id, deadline_date) where deadline_date is not null;
CREATE INDEX headings_idx_open
    on headings_idx (workspace_id) where todo_state = 'open';
CREATE INDEX links_idx_by_src on links_idx (src_note_id);
CREATE INDEX links_idx_by_target on links_idx (workspace_id, kind, target_key);
CREATE INDEX ids_idx_by_value on ids_idx (workspace_id, id_value);
CREATE INDEX ids_idx_by_note on ids_idx (note_id);
CREATE TRIGGER notes_index_insert after insert on notes
begin
    insert into dirty_notes (note_id) values (new.note_id) on conflict (note_id) do nothing;
end;
CREATE TRIGGER notes_index_update after update of local_source, workspace_id on notes
when old.local_source is not new.local_source or old.workspace_id is not new.workspace_id
begin
    insert into dirty_notes (note_id) values (new.note_id) on conflict (note_id) do nothing;
end;
CREATE TRIGGER notes_index_delete after delete on notes
begin
    insert into dirty_notes (note_id) values (old.note_id) on conflict (note_id) do nothing;
end;
insert into notes (note_id, title, base_version_id, base_source, local_source, server_source, updated_at, workspace_id, kind, journal_date, created_at) values ('88277a4b-971f-464e-9362-f92c8f1e56bf', 'First note', null, '', '#+TITLE: First note

Edited later
', '', 400, '84fbe184-adcb-45a8-8020-8ea7395faa14', 'page', null, 100);
insert into notes (note_id, title, base_version_id, base_source, local_source, server_source, updated_at, workspace_id, kind, journal_date, created_at) values ('cfefb325-75fe-46fb-9bf1-7a0e40f406e6', 'Kitchen', null, '', '#+TITLE: Kitchen
#+FOLDER: Home
* TODO Plant the beans
SCHEDULED: <2026-12-20 Sun>
', '', 200, '84fbe184-adcb-45a8-8020-8ea7395faa14', 'page', null, 200);
insert into notes (note_id, title, base_version_id, base_source, local_source, server_source, updated_at, workspace_id, kind, journal_date, created_at) values ('d1c7c4af-4f84-5c1d-a148-064c44432545', '2026-12-16', null, '', '#+TITLE: 2026-12-16
* Planned the [[Kitchen]]
', '', 300, '84fbe184-adcb-45a8-8020-8ea7395faa14', 'journal', '2026-12-16', 300);
insert into page_creates (note_id, source, kind, journal_date, created_at) values ('88277a4b-971f-464e-9362-f92c8f1e56bf', '#+TITLE: First note

From the start
', 'page', null, 100);
insert into page_creates (note_id, source, kind, journal_date, created_at) values ('cfefb325-75fe-46fb-9bf1-7a0e40f406e6', '#+TITLE: Kitchen
#+FOLDER: Home
* TODO Plant the beans
SCHEDULED: <2026-12-20 Sun>
', 'page', null, 200);
insert into page_creates (note_id, source, kind, journal_date, created_at) values ('d1c7c4af-4f84-5c1d-a148-064c44432545', '#+TITLE: 2026-12-16
', 'journal', '2026-12-16', 300);
insert into meta (key, value) values ('index_schema_version', '2');
insert into meta (key, value) values ('account_id', 'local');
insert into meta (key, value) values ('workspace_id', '84fbe184-adcb-45a8-8020-8ea7395faa14');
insert into meta (key, value) values ('imported_local_note', '88277a4b-971f-464e-9362-f92c8f1e56bf');
