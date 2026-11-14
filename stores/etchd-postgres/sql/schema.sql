-- Every statement is IF NOT EXISTS. After editing, run `npm run generate` to embed this file in the package.

create table if not exists "Resources" (
	id text collate "C" not null, -- byte order, so listByOwner pages in the same order on every store
	owner_id text not null,
	version integer not null,
	deleted boolean not null default false,
	action text not null,
	created_at timestamptz not null,
	updated_at timestamptz not null,
	updated_by text not null,
	impersonated_by text null,
	resource jsonb not null,
	constraint "PK_Resources" primary key (id)
);

create index if not exists "IX_Resources_OwnerId" on "Resources" (owner_id, id) where not deleted;

create table if not exists "Journal" (
	clock bigint not null, -- assigned by etchd in commit order, never by a sequence
	created_at timestamptz not null,
	resource jsonb not null, -- full snapshot of the resource after the write
	meta jsonb not null,
	constraint "PK_Journal" primary key (clock)
);

create table if not exists "IdempotentResources" (
	idempotency_key text not null, -- one row per keyed create, written in that create's transaction
	resource_id text not null,
	owner_id text not null, -- the owner the create wrote; a replay is refused once the resource has another
	request_hash text not null,
	created_at timestamptz not null,
	constraint "PK_IdempotentResources" primary key (idempotency_key)
);
