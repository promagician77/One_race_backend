-- Nitto Revival — Supabase schema
--
-- Mirrors prisma/schema.prisma. Identifiers are quoted camelCase to match
-- what Prisma generates, so rows map 1:1 onto the objects the services
-- already pass around and the repo layer needs no field translation.
--
-- Run this once in the Supabase SQL editor (or via psql) before starting the
-- server with SUPABASE_URL set.

-- ─────────────────────────────────────────────────────────────
-- players
--
-- id is the Supabase Auth user id, so a player row and its auth user are the
-- same identity. "passwordHash" stays for the offline fallback, which signs
-- users itself when Supabase is not configured; it is null for Supabase-auth
-- accounts and never leaves the server.
-- ─────────────────────────────────────────────────────────────
create table if not exists public.players (
  id             uuid primary key,
  username       text        not null unique,
  email          text,
  "passwordHash" text,
  cash           integer     not null default 3500,
  neighborhood   text        not null default 'HARBOUR',
  "streetCredit" integer     not null default 0,
  rank           text        not null default 'Noob',
  "totalRaces"   integer     not null default 0,
  wins           integer     not null default 0,
  "activeCarId"  uuid,
  "teamId"       uuid,
  "createdAt"    timestamptz not null default now(),
  "lastSeenAt"   timestamptz not null default now()
);

-- Usernames are compared case-insensitively on login, so the uniqueness has
-- to be case-insensitive too or two racers can differ only by capitals.
create unique index if not exists players_username_lower_idx
  on public.players (lower(username));
create index if not exists players_neighborhood_idx on public.players (neighborhood);
create index if not exists players_street_credit_idx on public.players ("streetCredit" desc);

-- ─────────────────────────────────────────────────────────────
-- cars
-- ─────────────────────────────────────────────────────────────
create table if not exists public.cars (
  id           uuid primary key default gen_random_uuid(),
  "ownerId"    uuid not null references public.players (id) on delete cascade,
  "modelId"    text not null,
  -- Not in the Prisma model, but the leaderboard groups on it and the
  -- in-memory repo has always stored it.
  "carClass"   text,
  nickname     text not null,
  "paintColor" text not null default '#1A1A1A',
  plate        text not null,
  impounded    boolean not null default false,

  "engineId"     text,
  "intakeId"     text,
  "exhaustId"    text,
  "turboId"      text,
  "nitrousId"    text,
  "tiresId"      text,
  "suspensionId" text,
  "transId"      text,
  "bodyId"       text,

  -- Gear arrays vary in length with the gearbox, so they stay JSON.
  "gearRatios"    jsonb not null default '[]'::jsonb,
  "finalDrive"    double precision not null default 4.10,
  "launchRpm"     integer not null default 0,
  "shiftPoints"   jsonb not null default '[]'::jsonb,
  "tirePressure"  double precision not null default 32,
  "clutchRelease" double precision not null default 0.5,
  afr             double precision not null default 14.7,
  compression     double precision not null default 9.5,
  "nitrousPoint"  double precision not null default 0,

  "engineHealth"       double precision not null default 100,
  "stressAccum"        double precision not null default 0,
  "passesSinceRebuild" integer not null default 0,

  "bestEt" double precision,
  "bestTs" double precision,

  "createdAt" timestamptz not null default now()
);

create index if not exists cars_owner_idx on public.cars ("ownerId");
-- Drives the leaderboard: quickest pass per class, nulls excluded.
create index if not exists cars_leaderboard_idx
  on public.cars ("carClass", "bestEt") where "bestEt" is not null;

-- ─────────────────────────────────────────────────────────────
-- races
-- ─────────────────────────────────────────────────────────────
create table if not exists public.races (
  id          uuid primary key default gen_random_uuid(),
  "roomId"    text,
  mode        text not null default 'H2H',

  "player1Id" uuid not null references public.players (id) on delete cascade,
  "player2Id" uuid references public.players (id) on delete set null,
  "car1Id"    uuid,
  "car2Id"    uuid,

  rt1  double precision,
  et1  double precision,
  ts1  double precision,
  ft1  double precision,
  red1 boolean not null default false,

  rt2  double precision,
  et2  double precision,
  ts2  double precision,
  ft2  double precision,
  red2 boolean not null default false,

  "winnerId" uuid,
  margin     double precision,
  wager      integer not null default 0,
  payout     integer not null default 0,

  "createdAt" timestamptz not null default now()
);

create index if not exists races_player1_idx on public.races ("player1Id");
create index if not exists races_player2_idx on public.races ("player2Id");
create index if not exists races_created_idx on public.races ("createdAt" desc);

-- ─────────────────────────────────────────────────────────────
-- teams and leaderboard — defined now so the schema matches Prisma; the
-- game does not write to them until M4.
-- ─────────────────────────────────────────────────────────────
create table if not exists public.teams (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,
  tag         text not null unique,
  "leaderId"  uuid,
  funds       integer not null default 0,
  "totalWins" integer not null default 0,
  "createdAt" timestamptz not null default now()
);

create table if not exists public.leaderboard_entries (
  id          uuid primary key default gen_random_uuid(),
  "playerId"  uuid not null references public.players (id) on delete cascade,
  "carClass"  text not null,
  "bestEt"    double precision not null,
  "bestTs"    double precision not null,
  period      text not null default 'ALL_TIME',
  "updatedAt" timestamptz not null default now(),
  unique ("playerId", "carClass", period)
);

create index if not exists leaderboard_class_idx
  on public.leaderboard_entries ("carClass", period, "bestEt");

-- ─────────────────────────────────────────────────────────────
-- Row Level Security
--
-- Every table is locked to deny-by-default. The game server reaches Postgres
-- with the service-role key, which bypasses RLS entirely, so no policy is
-- needed for it to work. The lock matters because the anon key is shipped in
-- the client: without this, anyone holding it could read every player's cash
-- and rewrite their own.
-- ─────────────────────────────────────────────────────────────
alter table public.players             enable row level security;
alter table public.cars                enable row level security;
alter table public.races               enable row level security;
alter table public.teams               enable row level security;
alter table public.leaderboard_entries enable row level security;
