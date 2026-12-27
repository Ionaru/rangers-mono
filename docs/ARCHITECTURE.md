# 7R Platform: Architecture & Build Plan

The rebuild of the 7th Ranger Group's software: a public website (info, handbook, briefing generator), a Discord bot, TeamSpeak role sync, and op-attendance tracking, tied together by a verified identity per member.

This document is the plan (the *what* and *why*) and it is the only spec: there is no separate requirements document, and "done" means the phase plan in §9 completes. Architectural decisions are in `docs/adr/`; terminology is in `CONTEXT.md`; every open question from the grilling is resolved in `docs/OPEN-QUESTIONS.md`. For the *how* (config, data-model DDL, sync/link/attendance mechanics) see `docs/IMPLEMENTATION.md`, and for the legacy data import see `docs/MIGRATION.md`.

---

## 1. Decisions at a glance

| Area | Decision | Ref |
|---|---|---|
| Identity | Discord is the hub and the site's only login; TeamSpeak and Steam link onto it | ADR 0001 |
| Roles | Discord roles are the source of truth; TeamSpeak is synced one-way from them | ADR 0002 |
| Role sync | Full reconcile, iterating **our members** (not the guild list), scoped to the mapping; unmapped TS groups (Server Admin, etc.) always persist; dry-run first, then a permanent blast-radius guard | ADR 0002 |
| Admin surface | No admin web UI: git-config mapping, admin slash commands (`/link-force`, `/attendance claim`, `/op skip`), CLI sync preview, read-only views only | ADR 0009 |
| Admin permission | A single boolean, derived from a configured set of Discord role ids (`DISCORD_ADMIN_ROLE_IDS`). No permission table, no tiers, no RBAC | this doc |
| Bot | HTTP-only (interactions + REST), no gateway, one runtime (Node) for web and worker; all commands are slash commands | ADR 0003 |
| **Attendance** | **Sample the single TeamSpeak Operations channel during the op window; no Arma integration.** It is a statistic nobody acts on: it gates nothing | **ADR 0007**, ADR 0010 |
| Event RSVP | The Saturday event's "Interested" list is **captured during the op** and cross-tabulated against who actually turned up. Discord cannot be asked after the fact, so it is a snapshot or it is nothing. Still acts on nobody | ADR 0020 |
| Legacy data | Import the ~99 identity links and the Assignable definitions. Do **not** import attendance, LOA, per-member assignments, or permissions | ADR 0002, `MIGRATION.md` |
| Deployment | We ship a `compose.yaml`. Where and how it runs is an operational concern for whoever owns the box, not an architectural decision this project makes. CI does own the *act* of deploying (pull, migrate, up), and its script knows the box is Windows | ADR 0005, ADR 0012 |
| Testing | No live test environment (no test guild, no dockerised TeamSpeak). Pure unit tests over the pure functions, and over anything that can be exercised without a socket (request handling, the retry loop, the command budget); the I/O layer itself is first exercised in production behind `SYNC_DRY_RUN` and the blast-radius guard | this doc |
| Repo/runtime | One monorepo, Node 26 + pnpm 12 workspaces, no Nx; every package has a `package.json` and exports its TypeScript source directly | ADR 0021 (supersedes ADR 0006 in part) |
| Database | PostgreSQL in Docker; Drizzle ORM (`1.0.0-rc.4`, pinned) + drizzle-kit | ADR 0008, ADR 0016 |
| Website | Public static content + Discord-authed member area: **read-only plus Steam linking**; handbook is Markdown in the repo | this doc |
| Briefing generator | Stateless client-side tool that emits SQF (optionally shareable via URL) | this doc |
| Steam link | A plain profile field. Steam OpenID proves account ownership and yields a SteamID64 members can use to find each other. Optional; gates nothing | this doc |
| TeamSpeak link | One at a time, self-service; proven by picking self from the online-clients list and typing back a code the bot pokes, via `/link` in Discord (replaced the web flow, which is gone) | ADR 0017 |
| Ops | Saturday only. The auto-created weekly Discord scheduled event *is* the Operation | this doc |
| Leave of absence | None. Who turns up for an op is the Discord scheduled event's native RSVP ("Interested") list, which the weekly job gives us for free. Phase 6 records that list during the op so turnout can be compared against it (ADR 0020); it is still not an absence concept | ADR 0010 |
| Force-link | Admins may manually link via slash command, flagged as unverified | ADR 0009 |

Confirmed unit facts: TeamSpeak is primary voice; the Arma server is self-hosted Windows with full access but **BattlEye off**; ops are **Saturday only**, mission time **20:00-23:00** Europe/Amsterdam (Discord event to 23:30); one Operations channel (ACRE2 handles squad comms); the rank ladder is **Recruit / Member / NCO / Officer / Reserve** (Reserve means "still one of us, not currently active" and sorts last); the legacy dump is in the repo at `data/Dump20260711.sql`; staying on TS3 and Arma 3. The legacy also ran Wednesday ops (119 of them). That is history: the unit does not any more.

---

## 2. System architecture

Three containers plus the unchanged external TeamSpeak and Discord. We ship the Compose file; the reverse proxy and TLS in front of it belong to whoever runs the box (ADR 0005).

```
                    ┌──────────────── compose.yaml (what we ship) ────────────────────────────────────┐
                    │                                                                                 │
 Internet ─443─▶ ┌───────────────┐        ┌───────────────┐          ┌───────────────┐                │
                 │ reverse proxy │──────▶ │  web (Astro   │─────────▶│   postgres    │◀──────┐        │
                 │ + TLS (host)  │        │  SSR, Node)   │          │  (Docker vol) │       │        │
                 └───────────────┘        └──────┬────────┘          └───────┬───────┘       │        │
                        ▲                        │ shares DB                 │ shares DB     │        │
 Discord interactions ──┘                        │                           │               │        │
 (Ed25519 webhook) ─────────────▶ /api/discord/interactions                  │               │        │
                                                 │ internal HTTP             │               │        │
                                                 │ (compose network only)    │               │        │
                                                 ▼                           │               │        │
                                        ┌───────────────┐  ServerQuery       │               │        │
                                        │    worker     │──(ssh:10022)──▶ TeamSpeak (extern) │        │
                                        │    (Node)     │──Discord REST──▶ Discord API       │        │
                                        └───────────────┘                                    │        │
                    │                    (samples Operations channel; reconciles TS groups;  │        │
                    │                     creates the weekly event; verifies links)          │        │
                    └─────────────────────────────────────────────────────────────────────────────────┘
```

- **reverse proxy + TLS**: already exists on the intended host. The `web` service is added as an upstream. Not our deliverable (ADR 0005).
- **web**: Astro 7 SSR on Node. Public site (static/prerendered), Discord-authed member area (read-only views plus Steam linking, ADR 0009), Discord OAuth login (Better Auth), Steam OpenID linking, and the Discord **interactions endpoint** (`/api/discord/interactions`, Ed25519-verified) handling all slash commands — including `/link`, which is where TeamSpeak linking lives (ADR 0017). There is no admin panel.
- **worker**: one long-running Node process holding the TeamSpeak ServerQuery connection (link verification + group reconcile + attendance sampling) and the scheduled Discord REST jobs (create the weekly event, poll roles, reconcile).
- **postgres**: the durable state web and worker share (identity links, role mapping, operations, attendance, link codes, auth/session tables).
- **web → worker, internal HTTP**: the worker exposes a small API on the Compose network only (never through the proxy, never public), because the TeamSpeak link flow needs live access to the ServerQuery connection the worker holds: `GET /internal/ts/clients` (online, unlinked clients for the pick-list) and `POST /internal/ts/poke` (send the link code). Authenticated with a shared secret (`WORKER_INTERNAL_TOKEN`). This is the only coupling between the two services beyond the database, and moving the link flow's UI to `/link` (ADR 0017) does not change it: the interactions endpoint lives in `web`, so the same calls now originate from the `/link` handlers instead of the link pages. It is deliberately synchronous: if the worker is down, linking fails loudly rather than silently hanging.

The worker and web are separate processes (worker runs continuously on timers and a persistent TS connection; web is request/response) but one repo sharing the domain and DB packages, which is the coupling that justifies the monorepo (ADR 0006).

---

## 3. Data model

PostgreSQL. Sketch (columns illustrative):

**member**: the person / hub.
- `id`, `discord_id` (unique, **required**), `display_name`, `disabled_at`, timestamps
- TeamSpeak (one current, replaceable): `ts_uid` (unique, nullable), `ts_nickname`, `ts_verified_at`, `ts_link_method` (`poke` | `manual` | `legacy_import`)
- Steam (optional, a plain profile field): `steam_id` (unique, nullable), `steam_verified_at`, `steam_link_method` (`openid` | `manual`)
- `manual` link method is the admin force-link flag (marks a link as not self-verified); `legacy_import` marks a link carried over from the old DB and flagged for re-verification.
- `disabled_at` is stamped by the role sync the first time a member is seen missing from the Discord guild (§4.4). In the legacy this column existed but was never used.

**assignable**: a rank / role / badge and its mapping.
- `id`, `kind` (`rank` | `role` | `badge`), `name`, `discord_role_id` (unique), `ts_sgid` (nullable), `sort_order`
- **Rank** is a member's standing and is **exclusive** (exactly one): Recruit, Member, NCO, Officer, Reserve.
- **Role** is a staff function a member is appointed to (Recruiter, Instructor, Mission maker). Additive.
- **Badge** is a training qualification a member earned (Medic, Marksman, Engineer, Armoured, Heavy Weapons, Leadership, Rotary Aviation, Fixed-Wing Aviation). Additive. A Role is not a qualification: Medic and Pilot are badges.
- No `category` column: `kind` + `sort_order` already cover grouping and display.
- The set of non-null `ts_sgid` is the "owned set" the sync reconciles; everything else on TS is left alone.
- The 8 legacy badges have **no Discord role** (they were TeamSpeak groups only). Since ADR 0002 makes Discord authoritative for every Assignable, Phase 0 creates the 8 badge roles in Discord and backfills the grants **from the live TeamSpeak server groups, not from the legacy dump**: the dump's 83 grants are years out of date, and TeamSpeak is the only place the current truth was ever kept (`pnpm badges:backfill`, MIGRATION.md).

**operation**: one op.
- `id`, `date`, `attendance_start` (20:00), `attendance_end` (23:00), `event_end` (23:30), `discord_event_id`, `prepared_at` (mission makers pinged), `announced_at` (@everyone posted), `last_sample_at`, `rsvp_refreshed_at`, `name`, `source` (`auto_weekly` | `manual`)
- The weekly job creates the Discord scheduled event and this row together, one per Saturday. The attendance sampler creates the same row too, idempotently on the unique `date`, so recording does not stop because `OP_EVENT_DRY_RUN` is still true.
- `last_sample_at` is the instant the Operations channel was last read for this op. It is what a restart closes still-open spans at (so an hour the worker was down is not credited), and it is the only thing that can answer "did the sampler run at all", which ADR 0007 warns nobody will otherwise notice. Null means it never ran.

**op_skip**: a Saturday the unit is not running its own op (hiatus, or a joint op hosted elsewhere).
- `date` (PK, matches `operation.date`), `reason`, `record_attendance`, `created_by` (Discord id), `created_at`
- Written by `/op skip`, removed by `/op unskip`. A table of its own rather than a flag on `operation`, because a skipped Saturday normally has no Operation: a row would count as an op nobody attended.

**attendance_session**: one continuous presence span in the Operations channel.
- `id`, `operation_id`, `member_id` (**nullable** = guest), `ts_uid` (raw sampled), `ts_nickname`, `joined_at`, `left_at`
- Reconstructed from periodic samples of the Operations channel. Credit is derived: a member is credited if the sum of in-window session minutes >= 60. Guest sessions (unlinked `ts_uid`) auto-backfill to a member the moment that person links their TeamSpeak identity.
- **Spans are persisted as they open and closed as they close**, not written in a batch at the window's end. The sampler's carried state therefore lives in this table rather than in the worker's memory, which is what lets a deploy in the middle of a three-hour op resume instead of losing the evening.

**operation_rsvp**: one Discord account that was on the op event's "Interested" list while the op ran (ADR 0020).
- `id`, `operation_id`, `discord_id`, `username` (snapshot), `first_seen_at`, `last_seen_at`; unique on (`operation_id`, `discord_id`)
- No `member_id`: the join to `member.discord_id` happens at read time, so somebody who first signs in after an op is still matched against it and nothing needs backfilling.

**link_code**: one-time TeamSpeak possession challenge.
- `id`, `code`, `member_id`, `target_ts_uid` (the client the member picked, that the bot pokes), `expires_at`, `consumed_at`
- Steam uses OpenID and needs no code.

**Auth/session tables**: owned by Better Auth, which has its own session table and signed cookie. **We configure no Astro session driver** (`@astrojs/node` registers an inert filesystem one by default; nothing calls `Astro.session`). A full Discord login was verified working on Deno + Postgres (before the move to Node, ADR 0021; not yet re-verified on Node) with no session store configured at all; the earlier claim that "logins break without unstorage in Postgres" is false. (Astro still hard-depends on the `unstorage` package; what we drop is the config, not the dependency.)

There is **no `loa` table**: leave of absence is not a concept in this system (see §1).

Fixes vs the legacy: operations are real rows with real windows (the legacy `operation` table had no date column at all); attendance still keys on the TeamSpeak identity (as before) but now resolves through the `member` hub; demotions propagate; Steam is actually wired up, as an optional profile field.

---

## 4. Subsystems

### 4.1 Website (`apps/web`, Astro 7 on Node)

- **Public:** landing/recruitment, about, handbook, briefing generator. The handbook is prerendered (static at runtime); the others are server-rendered so the header can greet a signed-in member. The handbook, being static, does the same swap client-side (`/api/nav-member`).
- **Handbook:** **Starlight**, Markdown in `content/handbook/` (migrate the current 21 files, ~31k words, 96 images, **and restore the older dropped sections** FAQ / Loadouts / Formations / Extended handbook, after a content sanity-check). Edited via GitHub/PR. The loadout Google Sheet stays external (linked from the handbook).
  - Astro renders Markdown natively; Starlight is not needed for that. It is here for the **sidebar nav and the built-in Pagefind search**, which is the whole value for a 31k-word document people look things up in. Today's table of contents is hand-maintained in `index.md`.
  - **No `starlight-versions`.** Nobody asked to browse historical handbook versions, and git history already answers "what did it say before". Dropped rather than carried.
  - **The files must stay `.md`, never `.mdx`.** The content embeds **92 raw HTML `<img>` tags** with inline styles (`style="float:right;width:500px;"`) plus 15 unclosed `<br>`. Astro Markdown passes raw HTML through untouched. MDX would parse them as JSX, where a string `style` attribute is invalid and an unclosed `<br>` is a parse error: converting to MDX breaks all 92 images at once.
  - **Migration cost is the images, not Starlight.** 103 files under `public/wiki/images/`, referenced by absolute `/wiki/images/...` paths, so either keep that path or rewrite all 96 references. The inline `float:right;width:500px` styles were authored against a wider column than Starlight's and should be stripped in favour of a content-width-aware image style.
- **Briefing generator:** a hydrated island (Preact/Svelte, decide in the web spike) reproducing the current tool's SQF output **byte-for-byte** (`createDiaryRecord` blocks in reverse insertion order). Stateless: fill in, copy the SQF, optionally share via a URL that encodes the inputs. No backend.
- **Member area (SSR, Discord-authed):** **read-only, plus Steam linking.** Your profile (Discord + linked TeamSpeak + linked Steam), link/unlink Steam, view your own attendance, and a read-only unit-wide attendance view at `/attendance` (admin-gated: ADR 0020). TeamSpeak linking is **not** here: it is the `/link` slash command in Discord (ADR 0017); the profile shows the link's status and points at the command. (Steam stays on the web because Steam OpenID is a browser redirect flow.) There is **no admin web panel** (ADR 0009): the Assignable mapping is git-config applied by a seed task, force-link (`/link-force`) and guest-claim (`/attendance claim`) are admin-gated slash commands, and the sync dry-run is `pnpm sync:preview`. No operations admin, no vetting view, no permissions screen.
- **Auth:** Better Auth with the Discord social provider (Lucia is deprecated). OAuth scopes stay at `identify` (+ `email`). Guild membership and roles do **not** come from OAuth: they come from the bot token (§4.4).
- **Discord interactions endpoint:** `/api/discord/interactions`, Ed25519 verified with native WebCrypto (no polyfill, no flags). It **fails closed**: any exception is a 401, never a 200. Discord deliberately sends invalid signatures to probe the endpoint and will remove the interactions URL if one is ever accepted. Verify over the raw request body bytes, never `JSON.parse` then re-stringify. Reply within 3 seconds or ack deferred (type 5), which matters on a cold container start. The key is `7R_Bot`'s, and it is per-application: a public key from one application and a bot token from another is exactly this failure, reachable by one wrong line in `.env` (§7).

### 4.2 Discord bot (HTTP-only)

Commands handled by the web interactions endpoint; scheduled writes run in the worker. All Discord calls use plain `fetch` (a ~20-line helper); `@discordjs/rest` costs 9 transitive dependencies including a second HTTP stack to buy rate-limit bucketing we do not need at roughly one request every three minutes.

- **Memes:** ported from `fun.py` (the image+caption pairs, the "slav" set, `!ff`/`!monkey`/`!medic`/`!8ball`/`!rps`, the `!slotting` squad-dealer), now slash commands with ephemeral replies and per-role gating. **The images are not hosted by the old bot.** They are Discord CDN attachment links hardcoded in `fun.py`, and they now return **404 to any anonymous client**: since 2023-24 Discord CDN links require signed `ex`/`is`/`hm` params, and they still render in Discord only because the client re-signs its own URLs. Procedure: call `POST /api/v9/attachments/refresh-urls` with a bot token that can read the messages those attachments live in, to get freshly-signed URLs, download all 25 images, commit them to the repo, and serve them from our own domain. `7R_Bot` is in the guild and should qualify; nobody has checked. If it does not, this is a one-off harvest and not a runtime dependency, so borrow the legacy token for it, locally and once. Either way that token never enters this repo (§7).
- **Role inspection:** "who has role X", "what roles does @user have", "who is missing role Y", roster export. Reads members via REST (GUILD_MEMBERS privileged intent, which the REST member list needs, not just the gateway).
- **Role and rank commands:** admin-gated `/role` and `/rank set`, honouring the role-hierarchy rule and writing audit-log reasons. Setting a rank removes the member's other rank roles: rank is exclusive.
- **Self-service TeamSpeak linking:** `/link` and `/unlink`, **member-facing, not admin-gated** (the only such write commands). `/link` runs the possession challenge in Discord: an ephemeral select of online unlinked TS clients, the worker pokes the picked client a one-time code, an [Enter code] button opens the modal the code is typed into. Replaced the web link flow, whose pages are now deleted (ADR 0017).
- **Force-link:** `/link-force`, admin-gated, marks the link `manual` (ADR 0009).
- **Weekly event (worker job):** a DST-correct reconciler that, a day before the announce weekday (default **Tuesday 18:00 local**, `OP_PREP_LEAD_DAYS`), idempotently creates the Saturday event (`POST /guilds/{id}/scheduled-events`, EXTERNAL, location = "7R Operations Server", a random in-game image as its cover banner) and the Operation row, and pings the **Mission maker** role in the mission-maker channel (`OP_PREP_CHANNEL_ID`) to set the mission and location on it; then on the announce weekday (default **Wednesday 18:00 local**) it pings **@everyone** in #arma_general with the event link (which unfurls the cover and the Interested button). The event is created early precisely so it is no longer announced as "Mission: TBD"; unset `OP_PREP_CHANNEL_ID` and both steps collapse back onto the announce moment. Creating the event needs **`CREATE_EVENTS` (1<<44)**, not `MANAGE_EVENTS` (1<<33), which only edits and deletes events that already exist and will 403 on create. A bot creating an event through the REST API is not expected to appear on the Interested list (the "creator auto-subscribes" behaviour is the Discord client's, not an effect of the POST), and Discord exposes **no bot endpoint to change an event's RSVP list**, so the job makes no such call; if the bot ever does show as interested it must be removed by hand. Event window 20:00-23:30 Europe/Amsterdam (attendance window 20:00-23:00). Behind `OP_EVENT_DRY_RUN` (default true) with a `pnpm op:preview`, as the first live pass @everyone-pings the guild. The event's native RSVP list is the unit's op planning: there is no LOA feature. **Calling a week off:** `/op skip` (admin-gated) makes the job leave a Saturday, or every Saturday in a range, alone; and deleting or cancelling the event on Discord withholds any ping still to come, without the event being re-created.

### 4.3 Identity linking

One Member, verified across three namespaces:
- **Discord**: proven by the OAuth login itself (the hub).
- **TeamSpeak**: possession challenge, bot-initiated (members cannot see the query bot to message it), run in Discord (ADR 0017): the member, connected to TeamSpeak, runs `/link`; the ephemeral reply lists the currently-online, unlinked TS clients (usually just them); the member picks themselves; the worker pokes that client a one-time code; the member types the code back into the command's modal to confirm. One current link, self-service replaceable (`/unlink` removes it). Linking also auto-backfills any guest attendance sessions with that `ts_uid`.
- **Steam**: Steam OpenID ("Sign in through Steam", live in 2026, ~60 lines direct). It proves account ownership and yields the SteamID64, which members can use to find each other in game. It is a **plain profile field**: optional, applies no vetting rule, and gates nothing. A member without one is not "incomplete".

### 4.4 Role sync (Discord → TeamSpeak, worker)

- **The reconcile iterates our members, not the Discord guild member list.** This is a bug fix against the earlier design. Looping over guild members means anyone who *leaves* the unit simply vanishes from the poll, is never reconciled, and keeps their TeamSpeak groups forever. Inverted: iterate the members in our database that have a linked `ts_uid`, and look up each one's Discord roles from the polled guild data. A leaver has no roles, so their desired set is empty, so every owned group is removed on the next pass. No special case needed. The same pass stamps `disabled_at` the first time a member is seen missing from the guild.
- **Poll:** guild members via REST every few minutes with the bot token. **Always pass `?limit=1000` and paginate with `after`**: `GET /guilds/{id}/members` defaults to `limit=1`, and missing this presents as "sync mostly doesn't work" rather than as an error. For a single member, `GET /guilds/{guild_id}/members/{user_id}` returns `roles[]`, needs no OAuth scope, 404s cleanly for non-members, and works with the user absent. Discord answers with weather often enough to matter (a 500 and three Cloudflare 52x in Phase 4's first week), so transient failures are retried inside the REST helper, and a pass that still fails is logged at once but pages only once failures accumulate (a leaky bucket: a failure adds one, a clean pass takes one away, paging at three), so a blip stays out of the channel and a real fault does not.
- **Reconcile:** the legacy `rangers-site` three-way algorithm: assign missing owned groups, remove owned groups they no longer qualify for, **never touch groups outside the owned set**. Operate on `cldbid`, which now arrives free: TeamSpeak is read **one owned group at a time** (`servergroupclientlist -names`, ~15 commands) rather than two commands per member (~200), which is what keeps a pass inside the ServerQuery command budget. Only a member who holds no owned group and is due one still needs `clientgetdbidfromuid`. The iteration order is unchanged and non-negotiable: the pass walks OUR members and uses the group lists as a lookup table, so the leaver fix below still holds. This is one of the pure functions the test suite covers, along with the gather that joins those lists to our members.
- **Blast-radius guard (permanent):** if a single pass would REMOVE owned groups from more than `SYNC_MAX_REMOVALS` members (default 5), it halts, applies nothing, and posts to the error Discord webhook. Normal operation touches 0-2 people, so a mass removal is definitionally a bug: a bad mapping, an empty Discord poll, TeamSpeak returning rubbish. Additions stay automatic. This is a standing guard, not a first-run check: the dry-run protects run #1, this protects run #200.
- **Dry-run:** `pnpm sync:preview` prints the plan and writes nothing. Run it before the first real sync (ADR 0009).
- **Transport:** ServerQuery via `ts3-nodejs-library`, **SSH on port 10022**, which is mandatory: TeamSpeak is reached over the public internet (`ts.7th-ranger.com`), so raw ServerQuery on 10011 would put the query password in cleartext on the wire on every reconnect. The library's SSH transport (`ssh2`) runs natively on Node. Its optional native addon `cpu-features` is deliberately not built: it stays denied in `allowBuilds` in `pnpm-workspace.yaml` (AGENTS.md).
- **The 10-commands-per-3-seconds flood limit is assumed to apply, always.** IP-allowlisting the query login lifts it and is still worth doing (`query_ip_allowlist.txt` on the TeamSpeak box, an operator action on a server we do not deploy), but it was not in force when Phase 4 shipped and nothing in the codebase can detect whether it is. The library's own reaction to being flooded is to re-send the same command a second later, forever, which turns a burst into minutes of one-command-per-second while holding the connection the `/link` flow shares. So the worker paces every command it sends through a sliding window sized under the limit, and the reconcile is shaped to need ~15 commands a pass rather than ~200. With the allowlist in place the ceiling simply never binds.

### 4.5 Operations & attendance (worker)

**Attendance is a statistic and nothing else.** Nobody acts on it: it gates no promotion, triggers no removal, and feeds no report anyone reads. It appears on a member's own profile and in a read-only site view. That is the whole feature, and it is the reason it sits late in the phase plan and is a candidate to cut (§10).

- **The weekly job** creates the Discord event + Operation (§4.2), one per Saturday.
- **Sampling:** during the attendance window (20:00-23:00 Europe/Amsterdam), the worker polls the single **Operations channel** membership via ServerQuery (`clientList({ cid })`) every ~90 seconds, recording which TS UIDs are present. The channel filter is applied **client-side by the library**, and `cid` there is a *string*: handing it a number matches nothing and records every op as empty, silently. `pnpm attendance:preview` exists to catch that before a Saturday does.
- **Reconstruction:** diff consecutive samples into `attendance_session` join/leave spans per TS identity (the legacy diffing approach). Resolve `ts_uid` -> member; unmatched = guest. Another of the pure functions the test suite covers.
- **Restarts and gaps:** spans are written as they open, so the sampler's state survives a deploy. If a pass finds `last_sample_at` more than two sample intervals old, the worker was away: every open span is closed **at that last sample** before the new one is applied, so a blind hour is not credited to everybody who happened to be in the channel when it went down. Anyone still there is simply re-opened, and spans sum.
- **Credit:** sum in-window minutes per member; credited if >= 60. Any span left open past its op's window end is closed at that end by a sweep that runs on every tick outside a window, which covers both the ordinary 23:00 close and a worker that died mid-op.
- **RSVP:** the event's "Interested" list is captured into `operation_rsvp` every ~15 minutes through the window, and compared against turnout (ADR 0020). Reading it is best-effort: a failure is logged and the sample still happens.
- **Guests:** a guest session backfills to a member automatically when that person links their TeamSpeak identity (ADR 0009). The `/attendance claim` admin command exists as a fallback for leftovers.
- **Views:** a member's own attendance on their profile; the unit-wide view (turnout over time, per-op RSVP cross-tab, roster counts, the guest worklist) is **admin-gated**, because a list of named people who did not turn up belongs with the few who have a reason to read it. Counts, never an Active/Inactive label.
- **No dry-run flag**, unlike the sync and the weekly event, and deliberately: this writes only our own tables from read-only calls, so a switch would guard nothing and would add the exact failure ADR 0007 warns about (shipped, never flipped, unnoticed for two years). The preview task is the pre-flight check instead.
- **No historical import.** Attendance starts from zero (§8).
- No Arma server connection, no framework changes, no log parsing, no A2S.

---

## 5. Repo layout

```
rangers-platform/
  package.json              # scripts (the task interface), packageManager (pnpm is pinned exactly)
  pnpm-workspace.yaml       # workspace members, allowed and denied dependency builds
  pnpm-lock.yaml            # committed; the only lockfile
  .node-version             # Node is pinned exactly (also both Dockerfiles; CI compares them)
  compose.yaml              # web + worker + postgres (this is the deployment deliverable)
  CONTEXT.md                # glossary
  data/
    Dump20260711.sql        # the legacy MySQL dump
  docs/
    ARCHITECTURE.md         # this file (the spec)
    OPEN-QUESTIONS.md       # resolved-question log
    IMPLEMENTATION.md       # the how
    MIGRATION.md            # legacy import
    adr/                    # 0001..0021
  packages/
    config/                 # env parsing, fails loud at boot
    domain/                 # Member, Operation, Assignable, attendance rules; zero I/O
    db/                     # Drizzle schema + drizzle-kit migrations + queries (ADR 0008)
    discord/                # fetch-based REST helpers, Ed25519 verify, command definitions
    teamspeak/              # ServerQuery client, group reconcile (ported), channel sampling, poke-link
    identity/               # linking logic, link codes
  apps/
    web/                    # Astro 7 SSR
    worker/                 # Node long-running process
  content/
    handbook/               # Markdown + images (migrated + restored sections)
```

Packages export their TypeScript source (`./mod.ts`) and Node strips the types when it loads them. That works because pnpm links workspace members by symlink, so the real path is `packages/<name>`, outside `node_modules`; Node refuses to strip types under `node_modules`, so a package must never be copied there (the worker image installs in place, and the web bundle inlines `@7r/*`). See ADR 0021.

Two survival rules in the worker: a `process.on("unhandledRejection")` handler that logs and continues (Node exits the process on an unhandled rejection by default; a stray error must not drop the TS connection), and a clean ServerQuery reconnect (reuse the legacy's `removeAllListeners` reconnect guard).

Build notes: the images build from `pnpm-lock.yaml` with `--frozen-lockfile` and start with `node`; nothing is fetched at boot, and a build-time check (the externals check for web, a smoke import for the worker) fails the build instead of the first request. Apply DB migrations with the runtime migrator (`drizzle-orm/postgres-js/migrator`), never `drizzle-kit migrate`, which would pull drizzle-kit's whole dependency tree (esbuild among it) into the image.

---

## 6. Deployment & operations

**Infrastructure is out of scope (ADR 0005).** The deliverable is a `compose.yaml`. Where and how it runs is an operational concern for whoever owns the box, not an architectural decision this project makes.

- **What we ship:** `web` + `worker` + `postgres`, with Postgres on a Docker-managed volume, and the `web` service exposed for the host's existing reverse proxy to front.
- **Secrets:** Compose file-based `secrets:` for the DB password and the DB URL. The four Discord values (`7R_Bot`'s bot token, client id, client secret and public key), the TeamSpeak query password, the session key and the error-alert webhook live in a git-ignored `.env` on the box, loaded into `web` and `worker` with `env_file:` (ADR 0014). Not committed, not in images. All four Discord values come from the **same application**: mixing two applications is a silent 401 on every interaction (§7).
- **CI/CD:** GitHub Actions builds images to GHCR (reuse the existing namespace); deploy by `docker compose pull && up -d`, pinned to a commit SHA. No Watchtower on our own images.
- **Logging:** turn on `json-file` log rotation. Docker does none by default and a chatty container can fill the disk. Both services log structured JSON lines through LogTape, from one shared package, and `LOG_LEVEL` is what decides how much of it survives (ADR 0019).
- **Observability:** the worker posts its own errors to a private Discord webhook. The blast-radius guard (§4.4) posts there too.
- **No backups (ADR 0011).** No restic, no off-box storage, no restore drill, no second key-holder. The only irreplaceable data is roughly 100 TeamSpeak links, a few kilobytes. Everything else rebuilds itself: Discord roles live in Discord (ADR 0002), the Assignable mapping is git-tracked config (ADR 0009), Steam is a re-linkable profile field, the handbook is in git, and no attendance history is imported. Worst case, the unit re-links over a week. (Non-binding suggestion, not a requirement: a `pg_dump` to another folder on the same box costs nothing and guards against a bad migration, which is a likelier failure than losing the disk.)

**Known hazard, owned by the operator, not solved here:** on Windows, Docker Desktop's engine only starts inside an interactive Windows login session (docker/roadmap#515, open since 2023). After an unattended reboot there is no daemon, `restart: unless-stopped` never fires, and the stack stays down silently. Recorded, not fixed.

**Second known hazard, same owner:** starting a container on that box can fail with `failed to add the host (veth…) <=> sandbox (veth…) pair interfaces: cannot allocate memory`, Docker Desktop's Linux VM refusing to allocate the container's veth pair. It is a documented intermittent with no upstream root cause (moby#46401, docker/for-linux#1443), it fires with RAM to spare, and the only lever on the box is how much memory the VM is given. It bit the deploy on 2026-08-03, in the window where ADR 0013 has already stopped `web` and `worker`, so the failure was an outage rather than a no-op. `cd.yaml` retries the final `up` three times to take the common case off the table; the fault itself is the operator's.

---

## 7. Security

- **The platform runs as its own bot account, `7R_Bot`.** Ours, already in the guild, and previously the bot behind the old `/loa`. The legacy bot's *commands* are ported (§8); its account and its token are not (ADR 0015). What that buys: the credential is ours, so rotating it is one line of `.env` and a restart, and nothing in Phase 0 waits on someone else handing a secret over.
- **The 2019 token was never leaked, and we do not touch it either way.** `joeyyyb/7r-discordbot` has been private since it was created in 2019; earlier drafts of these docs assumed it had been public and built a rotate-first ordering on top of that. It had not, so there is no rotate-first step anywhere. What remains true: it is committed to that repo's history, so treat it as a credential several people can read, and do not commit it to this one. It stays with the legacy bot, which keeps running (§9).
- **The Arma server password is not a secret from the unit, and `!server` printing it is not a leak.** Anyone who can reach the bot can already reach the server, so the command is how that password is *distributed*, not how it escapes. Earlier drafts of these docs called it a leak and asked for the command to be removed; that was wrong. Port it as-is.
- **But the value must never appear in this repo, which is public.** It does not follow from "the unit may all know it" that GitHub may. It belongs in `.env` like any other secret (ADR 0014), read at boot, never in source, docs, tests or a commit message. This is exactly the distinction the old bot got wrong by hardcoding it.
- **The current value is public, and stays public. Accepted, knowingly.** It was written into these docs in plain text and pushed, so it must be assumed read by anyone. It is **not** being changed: the only thing it gates is joining the Arma server, the realistic worst case is a stranger wandering in, and rotating it today would mean editing and redeploying the legacy bot that hardcodes it. That is not worth it for this. Two things follow. Do not attempt to rewrite git history: it cannot un-publish what forks, clones and caches already have, and it would buy nothing here anyway, because the value is not changing. And revisit the decision the moment it stops being expensive: once the bot reads the password from `.env` (Phase 5), changing it is one line and a restart, so if a stranger ever does wander in, change it then.
- **Least privilege** for `7R_Bot`: **`CREATE_EVENTS` + `MANAGE_ROLES`**, plus the **GUILD_MEMBERS** privileged intent enabled on *its* application in the developer portal (required for the REST member list, not only for the gateway). Nothing more at the guild level; the Phase 5 weekly announcement additionally needs, **in #arma_general only, Send Messages + Mention @everyone** (without the latter the text renders but pings nobody), and **Read Message History** so it can dedup its own prior post and never double-ping. The mission-maker ping a day earlier needs the same three **in `OP_PREP_CHANNEL_ID` only**, where Mention @everyone covers mentioning a role that is not marked "allow anyone to @mention" in Discord (marking the role mentionable instead is the alternative, and keeps that grant off the bot). Not `MANAGE_EVENTS`: it cannot create. **Measured (`pnpm phase0:check`, 2026-07-14): it does NOT hold Administrator.** This document long claimed it did, "left over from its `/loa` days", and built a dial-it-back task on top of that. It has `MANAGE_ROLES` and the intent, and at that date it was **missing `CREATE_EVENTS`**, so the least-privilege task was never "remove Administrator", it was "**add `CREATE_EVENTS`**". **That has since been done, or is otherwise no longer true.** Measured 2026-09-14 from the database rather than from the portal: the ops of 2026-08-29, 09-05 and 09-12 all carry a `discord_event_id`, so the weekly job has been creating scheduled events successfully for at least three weeks. What that proves is the *capability*, not which grant supplies it: a create succeeds with `CREATE_EVENTS` **or** with Administrator, and this evidence cannot tell them apart. Run `pnpm phase0:check` if which one matters, because "Administrator, still" and "`CREATE_EVENTS`, correctly" are the same to Discord and very different to ADR 0015.
- **Two things Administrator does not buy**, because neither is a permission. The **GUILD_MEMBERS intent** is an application toggle, off by default, and a `/loa` bot had no reason to turn it on: without it the REST member list is refused and Phase 4 quietly does nothing. And **role hierarchy still applies**, so `7R_Bot`'s own role must sit **above** every Assignable role it writes. Miss either and the bot looks healthy while every write 403s.

- **`7R_Bot` sits below Officer and NCO, and that is deliberate and permanent.** Measured 2026-07-14: its highest role is at position 28, under Officer (30) and NCO (29); it outranks the other six Assignables, and newly created badge roles land at the bottom of the list, so they are below it by construction. It cannot be raised, because raising a role requires holding one above it and the people doing this work are not Officers, and it *should* not be: the top of the rank ladder is hand-assigned by the people who hold it, on purpose. Three consequences, and none of them touch the phase that pays for the project:
  - **Phase 4's sync is entirely unaffected.** The reconcile *reads* Discord roles and *writes* TeamSpeak groups (ADR 0002). It never writes a Discord role, so hierarchy is irrelevant to it.
  - **The badge backfill works**, because those roles are created beneath the bot.
  - **Phase 5's `/rank set` cannot promote to, or demote from, Officer or NCO.** Rank is exclusive, so setting a rank means removing the others, and removing Officer from somebody is exactly the write that 403s. The command must **refuse** those cases with a clear message rather than half-applying a rank change and reporting success. Promotion into the top two ranks stays a human act in Discord, which is what the unit wants anyway.
- **Interactions endpoint fails closed** (§4.1). A single accepted invalid signature gets the endpoint removed by Discord, which is a silent, delayed bot death.
- **Admin** is a single boolean derived from `DISCORD_ADMIN_ROLE_IDS`. No permission table, no tiers. The legacy 7-permission model is deliberately not ported.
- **Privacy (EU unit, GDPR-lite):** store only `discord_id`, `ts_uid`, `steam_id`, display names, attendance timestamps. No LOA data exists in this system at all. Members can self-unlink and request deletion. Document retention.

---

## 8. What we carry over from the old code

- **Steal:** the `rangers-site` TeamSpeak three-way reconcile (`teamspeak.service.ts`), its reconnect guard, and its `record-operation-attendees` channel-sampling + diffing (now the core of attendance); the identity-hub shape; the Assignable idea (rank/role/badge). The `rangers-mono` handbook content + the briefing generator's exact SQF template. The `fun.py` meme content and `!slotting` algorithm.
- **Bin:** EOL toolchains, the Nx build, discord.py 1.3.4, the old secret handling (committed into the repo rather than injected), the add-only Discord sync, the empty legacy OperationModel, the 7-permission model, and the bot account itself: the commands port, the account does not (ADR 0015).
- **Memes:** the 25 images are *not* hosted by the old bot and are *not* still fetchable. They are Discord CDN attachment URLs that 404 anonymously. Refresh the URLs via `/attachments/refresh-urls`, download, commit to the repo, self-host (§4.2).
- **Migrate from the legacy dump (`data/Dump20260711.sql`):** the ~99 Discord-to-TeamSpeak identity links (`member.discord_id` + `ts_uid`, marked `legacy_import` and flagged for re-verification), and the Assignable **definitions** (names + Discord role ids). TeamSpeak sgids are re-derived by name against the **live** server, never taken from the dump: the dump holds two families of ids for the same group names because the TS server was rebuilt at some point, and the stored numbers may be dead. Steam **was** populated (23 users have a SteamID64), contrary to the earlier claim.
- **Do not migrate:** per-member rank/role/badge assignments (Discord is the truth), sessions, applications, incidents, enjinTags, migrations, permissions, LOA, and **historical attendance**.
- **Why no historical attendance** (75,241 samples, 401 operations): it is a stat nobody acts on; the last write was 2024-07-27, two years dead, and the unit did not notice; 113 of the 401 ops have zero samples; the legacy `operation` table has no date column at all; 90 of the 188 TeamSpeak attendees link to no member; and its 15-minute sample resolution does not match our 90-second sampling, so importing it would quietly mix two precisions in one column. Attendance starts from zero.

Real legacy row counts (parsed from the dump; the AUTO_INCREMENT values quoted previously were wrong): `user` **150** (all 150 have a Discord id, 99 have a TeamSpeak id, 23 have Steam, 76 have a rank, `disabled` is 0 for every row), `teamspeakUser` 228, `operation` 401, `attendance` 75,241, `loa` 2,667, `badge` 8, `role` 3, `rank` 5, `permission` 7, `user_badges_badge` 83 grants across 32 members, `user_roles_role` 21. `application`, `incident` and `incident_users_user` are empty stubs.

---

## 9. Phased build plan

This plan has been re-cut twice, in opposite directions, because the ground changed between the cuts. The first re-cut: the legacy-era plan put TeamSpeak sync at Phase 5 of 7, behind a full rebuild of a website that already works, and that was backwards while nothing was built — the unit's real, felt, recurring pain is hand-managing TeamSpeak groups, and the content port blocks nobody. The second re-cut (2026-07-15), made with Phases 1 and 2 built: the new web app exists but serves nothing the unit can be pointed at, so every further phase in the old order would have shipped onto a shadow deployment while everyone keeps using the old site. **Public content is now the MVP and moves from last (old Phase 6) to next (Phase 3):** once the homepage, the handbook and the briefing generator exist, the website switches over to the new stack, and everything built after that lands on the real website instead of behind it. TeamSpeak sync is still the phase that pays for the project; it follows immediately after the cutover, unchanged in content. Phases 0-2 keep their numbers and their scope.

- **Phase 0 - Prep (no code):** stand `7R_Bot` up as the platform's Discord application (its bot token, client id, client secret and public key into `.env`; the GUILD_MEMBERS intent enabled; its role moved above every Assignable role; its Administrator grant dialled back to `CREATE_EVENTS` + `MANAGE_ROLES`; any surviving `/loa` registration cleared); harvest and commit the 25 meme images via `/attachments/refresh-urls`; **create the 8 badge roles in Discord and backfill the 83 legacy grants** (scriptable: every legacy user has a Discord id). The badge backfill writes Discord roles, so it runs *after* the bot is set up, not before. Confirm the guild and the GHCR namespace, which do not change. The legacy dump is already at `data/Dump20260711.sql`. (No token rotation, and no token to rotate: §7.)
- **Phase 1 - Foundation (built):** monorepo skeleton (workspaces; Deno at the time, Node and pnpm since ADR 0021), `config`, `domain`, `db` (Drizzle schema + first migration), Compose with Postgres, CI to GHCR.
- **Phase 2 - Identity (built, minimal web app):** Discord login (Better Auth), member profile, TeamSpeak linking (pick-from-list + poked code, as web pages that served until Phase 5's `/link` replaced them and they were deleted: ADR 0017), Steam OpenID linking. No public content yet. Import the legacy identity links here.
- **Phase 3 - Public content (the MVP):** the public site, branding, handbook (Starlight, no versioning; migrate the 21 `.md` files, move the 103 images, strip the inline `<img>` styles, restore the dropped sections), the stateless briefing generator (SQF byte-for-byte). **Ends with the cutover:** the domain switches from the current public site to the new stack, and everything built afterwards ships on the real website. None of this content needs Phase 0 or a Discord application — the public pages are static and the briefing generator is client-side — so the cutover does not wait on Phase 0 either; only *logging in* to the member area that comes along with it does.
- **Phase 4 - TeamSpeak sync:** ServerQuery worker, seed the Assignable mapping from git config (sgids resolved live by name, with the proposed mapping printed to the terminal for confirmation before any write), Discord-to-TeamSpeak reconcile with `pnpm sync:preview` first, then the blast-radius guard. **This is the phase that pays for the project.**
- **Phase 5 - Discord bot:** interactions endpoint (slash commands, message components and modals), slash memes, role inspection, `/role` and `/rank set`, `/link` and `/unlink` (ADR 0017), `/link-force`, and the weekly scheduled-event job (which creates Operations). Three steps here are destructive by design, the first two on our own application and nobody else's: registering commands is a bulk overwrite of `7R_Bot`'s command list, which takes any surviving `/loa` with it (there is no LOA feature: ADR 0010); pointing the Interactions Endpoint URL at us takes over delivery for every command that application owns; and shipping `/link` removes the web TeamSpeak link/unlink pages it replaces.
- **Phase 6 - Attendance:** Operations-channel sampling, session reconstruction, read-only member and site views, guest auto-backfill on link, `/attendance claim`, and the event RSVP recorded and compared against turnout (ADR 0020). No historical import.

There is no Phase 7. Backups are cut (§6) and infrastructure is out of scope (ADR 0005). What remained of "hardening" (log rotation, error-to-Discord alerts, resource limits) folds into the phases that need it.

**The website cutover is Phase 3's exit; everything else stays incremental.** Switching the domain from the old public site to the new stack is the one deliberate cutover instant in the plan, and it happens as soon as the homepage, handbook and briefing generator exist. The old Discord bot keeps running regardless, before and after it. Nothing currently writes TeamSpeak server-groups: the legacy sync was never finished, and the attendance recorder's last write was 2024-07-27. So the new reconcile is the only writer, there is no old sync to fight, and no "kill the old sync" step is needed. The two bots are separate accounts on separate tokens (ADR 0015), so nothing we deploy can disturb the old bot and it can be retired on its own schedule, with no credential handover. Its `!` prefix commands cannot collide with our slash commands either. The only collision is inside our own application: `7R_Bot` may still carry `/loa`, and clearing that is ours to do (Phase 5). TeamSpeak groups are maintained **by hand** today, and that hand-work is the toil this project actually removes.

**Testing**: there is no live test environment, no test Discord guild and no dockerized TeamSpeak server. Testing is pure unit tests over the pure functions (the three-way group reconcile, the gather that joins TeamSpeak's group lists to our members, and the sample-to-session reconstruction) plus whatever else can be reached without a socket: the worker's internal API, the Discord retry loop, the ServerQuery command budget. The I/O layer is exercised for the first time in production, behind `SYNC_DRY_RUN` and the blast-radius guard. The cost of that trade-off is real and is accepted: transport, auth, escaping and pagination bugs surface against the live server, on the live guild, in front of the unit. The guard exists precisely because that is where they will surface.

---

## 10. Deferred / revisit triggers

- **Attendance itself:** it is a statistic nobody acts on. If that is still true once it ships, cutting the feature is on the table: it is the largest chunk of running machinery in the system that serves no decision. Revisit if anyone ever asks to *act* on the number (promotion gates, activity checks); until then it stays optional and last.
- **Gateway bot** (passive memes, instant auto-role, instant sync): revisit only if genuinely wanted. It was technically viable on Deno (a live gateway connection from Deno 2.9.2 returned `op = 10 HELLO` with zero npm packages; not measured on Node, where gateway clients are the common case), so the reason we do not have one is not "it breaks": it is that no always-on stateful process is needed, and the interactions endpoint is just a route the web app already serves (ADR 0003).
- **Hosting:** out of scope (ADR 0005). If the game server suffers during ops, moving the stack to another host is the operator's call and costs nothing architecturally, since nothing in it needs the game box.
- **Channel subtree for attendance:** if ops ever split into TeamSpeak sub-channels, widen sampling from the single Operations channel to the parent + descendants (ADR 0007).
- **TeamSpeak 6:** staying on TS3. Keep the TS transport behind an interface so it stays swappable, but the SSH transport is not optional and the interface must never permit a fallback to raw ServerQuery on 10011 (§4.4).
- **Drizzle 1.0:** adopted, pinned at `1.0.0-rc.4` (ADR 0016). Do not adopt the relational query builder (`.query` / `relations()`, which 1.0 removed) and do not use the global `casing` option; the design uses only the core `pgTable` builder.
- **Arma engine move (Reforger/Arma 4):** does not affect attendance (it is TeamSpeak-based); would at most affect what a Steam id means on a profile.
