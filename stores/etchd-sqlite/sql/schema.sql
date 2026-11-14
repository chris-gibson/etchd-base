create table if not exists "Resources" (
	id text collate binary not null primary key,
	owner_id text not null,
	version integer not null,
	deleted integer not null default 0,
	action text not null,
	created_at text not null,
	updated_at text not null,
	updated_by text not null,
	impersonated_by text null,
	resource text not null
) strict;

create index if not exists "IX_Resources_OwnerId" on "Resources" (owner_id, id) where deleted = 0;

create table if not exists "Journal" (
	clock integer not null primary key,
	created_at text not null,
	resource text not null,
	meta text not null
) strict;

create table if not exists "IdempotentResources" (
	idempotency_key text not null primary key,
	resource_id text not null,
	owner_id text not null,
	request_hash text not null,
	created_at text not null
) strict;

create table if not exists "CommitGuard" (ok integer not null check (ok = 1)) strict;
