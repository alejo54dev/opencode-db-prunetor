# DB Prunetor (keep opencode's brain lean)

![Version](https://img.shields.io/badge/version-1.1.34-blue)
![License](https://img.shields.io/badge/license-AGPL%203.0-blue)
![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-purple)

> opencode's SQLite database grows forever. Event-sourcing rows pile up from sessions you'll never reopen. Your AI should not choke on its own history.

## 💡 What it does

> Lightweight, automatic database maintenance. You do nothing.

- **Copy and it works** — single TypeScript file, native `bun:sqlite`. No npm, no node_modules, no drama.

- **Runs on startup** — maintenance fires in a nested Worker thread the moment opencode loads, fully off the backend event loop so startup is never blocked.

- **Integrity gate** — it first proves the database is healthy. A suspect database is never pruned.

- **Full prune, correct order** — deletes every session whose `time_updated` is older than `data_keep_days` (and greater than zero). In v2 the live table is `session_v2`, while sessions migrated from v1 remain in `session`; both are pruned when present. Foreign keys (`ON DELETE CASCADE` with `PRAGMA foreign_keys = ON`) remove the subtree — `session_message`, `session_part`, `session_inbox`, `instruction_entry`, `instruction_state` and `blob_ref` from `session_v2`; `message` → `part`, `session_share` and `todo` from `session` — inside one transaction. `event_sequence` has no FK: only the aggregates owned by the pruned session ids are swept, so project-level aggregates survive. Jobs, automations and `blob_v2` references are cleaned **before** the session delete, dangling `parent_id` / `fork_session_id` links are cleared, and old orphan blobs are reclaimed **after** the cascade removes their `blob_ref` rows. Projects are never deleted: opencode keeps the current project row alive for session creation. Every known reference is cleaned.

- **Reclaims the space** — after a run, the file is compacted (`VACUUM` + WAL truncate) when free pages reach 20% of the file or the database is at least `vacuum_at_gb` with free pages, so freed space actually returns to disk, not just to the freelist. `VACUUM` needs an exclusive lock, so when several opencode instances share the DB it is deferred to a quiet window (logged as `Compaction deferred`) instead of failing. When no `VACUUM` is needed, `PRAGMA optimize` + a WAL truncate still run cheaply.

## 🧠 Philosophy

Maintenance is a habit, not an emergency. A small, safe pass on every startup beats a scary 6 GB cleanup after months of neglect.

The plugin never blocks you, never touches opencode's own connection settings, and never mutates a database it cannot first prove is healthy.

## 🔄 How it works

```mermaid
flowchart TD
    A["🚀 opencode starts<br/>spawns nested Worker"] --> B["🗄️ Open ephemeral connection<br/>(WAL + safe pragmas)"]
    B --> C{"DB healthy?"}
    C -->|"❌ no"| Z["🛑 Abort — no prune"]
    C -->|"✅ yes"| L["🔒 Acquire .prune.lock<br/>(wx create; token + TTL steal)"]
    L -->|"❌ held"| K["🔚 Close connection"]
    L -->|"✅ free"| G["🧹 One txn: journal + refs → DELETE sessions<br/>(FK cascade)"]
    G --> E{"Rows deleted?"}
    E -->|"❌ no"| R["📊 PRAGMA optimize<br/>🗜️ WAL truncate<br/>📝 Log: no prune needed"]
    R --> K
    E -->|"✅ yes"| H{"free ≥ 20% or<br/>db ≥ vacuum_at_gb with free pages?"}
    H -->|"❌ no"| O["📊 PRAGMA optimize<br/>+ WAL truncate"]
    H -->|"✅ yes"| M["🗜️ VACUUM + WAL truncate"]
    M --> J["📋 Report (sizes)"]
    M -->|"⚠️ DB in use"| D["📝 Log: Compaction deferred"]
    O --> K
    J --> K
    D --> K

    style A fill:#1a1a2e,stroke:#e94560,color:#fff
    style B fill:#0f3460,stroke:#53a8b6,color:#fff
    style C fill:#16213e,stroke:#e94560,color:#fff
    style E fill:#16213e,stroke:#e94560,color:#fff
    style G fill:#0f3460,stroke:#53a8b6,color:#fff
    style H fill:#16213e,stroke:#e94560,color:#fff
    style O fill:#0f3460,stroke:#53a8b6,color:#fff
    style M fill:#0f3460,stroke:#53a8b6,color:#fff
    style J fill:#1a1a2e,stroke:#e94560,color:#fff
    style D fill:#1a1a2e,stroke:#e94560,color:#fff
    style K fill:#1a1a2e,stroke:#e94560,color:#fff
    style R fill:#1a1a2e,stroke:#e94560,color:#fff
    style Z fill:#1a1a2e,stroke:#e94560,color:#fff
    style L fill:#0f3460,stroke:#53a8b6,color:#fff
```

### What gets touched

| Table | Action |
|---|---|
| `session`, `session_v2` | `DELETE` where `time_updated > 0` and older than the cutoff |
| `session_message`, `session_part`, `session_inbox`, `instruction_entry`, `instruction_state`, `blob_ref` | removed by `ON DELETE CASCADE` from `session_v2` |
| `message` → `part`, `session_share`, `todo` | removed by `ON DELETE CASCADE` from `session` |
| `event_sequence` | `DELETE` only where `aggregate_id` is one of the pruned session ids |
| `job` | `DELETE` where `session_id` or `child_session_id` is a pruned id |
| `automation` | `UPDATE` → `session_id = NULL`, `last_message_id = NULL` |
| `blob_v2` | `DELETE` where `session_id` is a pruned id |
| `blob` | `DELETE` old rows (`time_created` past the cutoff) whose hash is no longer in `blob_ref` |
| `session_v2` links | `parent_id` / `fork_session_id` set to `NULL` when they point to a missing session |
| projects | **never touched** |

Every statement is guarded by `sqlite_master` checks, so the plugin also survives a database where a table does not exist yet. The whole prune runs in one transaction: the session deletes and the `blob` cleanup that follows them are committed together, and blobs are only removed when they are old enough that an upload in progress cannot be caught.

### Connection settings

The plugin opens its own ephemeral connection and never touches opencode's:

```sql
PRAGMA journal_mode = WAL ;
PRAGMA synchronous  = NORMAL ;
PRAGMA busy_timeout = 5000 ;
PRAGMA foreign_keys = ON ;
PRAGMA temp_store   = FILE ;
PRAGMA cache_size   = -16384 ;
```

During compaction the busy timeout is lowered to 1000 ms so a DB held by another instance fails fast and is deferred instead of blocking.

## 🎯 Use cases

**Disk creep.** After weeks of sessions, `opencode.db` grows as parts, messages and the event journal pile up from sessions you'll never reopen. The plugin trims the dead weight on every startup.

**Replay safety.** Event-sourcing rows are only needed to reconstruct old sessions. Once a session goes inactive, its rows are dead weight — and a session that goes inactive for good is removed entirely, cascade and all.

**Peace of mind.** An integrity gate means a prune can never be the thing that breaks your history.

## 🚀 Installation

```bash
cp db-prunetor.ts ~/.config/opencode/plugins/db-prunetor.ts
cp db-prunetor.jsonc ~/.config/opencode/db-prunetor.jsonc   # optional, defaults are used otherwise
```

No npm, no build step, no dependencies. OpenCode runs TypeScript natively. Restart opencode; maintenance runs automatically on startup (in a nested Worker).

## ⚙️ Configuration

Copy `db-prunetor.jsonc` (included in this repo) to `~/.config/opencode/` and edit:

```jsonc
{
	"enabled": true,             // master switch
	"data_keep_days": 30,        // delete sessions inactive > N days (and all their data)
	// "store_path":             // optional override db path; auto-detected if omitted
	"vacuum_at_gb": 1,           // VACUUM when free pages >= 20% or db >= N GB with free pages; 0 disables the size trigger
	"log_level": "info",         // "silent" | "error" | "info" | "debug"
}
```

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Master switch |
| `data_keep_days` | `30` | Delete sessions inactive beyond this many days — and every table belonging to them (min 1) |
| `store_path` | *auto-detected* | Optional override for opencode's database location; a leading `~` is expanded |
| `vacuum_at_gb` | `1` | Also `VACUUM` when the db file is ≥ N GB and has free pages; `0` disables the size trigger (the free-page trigger stays) |
| `log_level` | `"info"` | `"silent"`, `"error"`, `"info"`, `"debug"` |

**Database location is automatic.** The plugin resolves opencode's database the same way opencode itself does:

1. `OPENCODE_DB` wins. `:memory:` or an absolute path is used as-is; a relative path is joined to the data directory.
2. Otherwise it uses `<dataDir>/opencode.db`, where `dataDir` is `$XDG_DATA_HOME/opencode` or `~/.local/share/opencode`.

In-memory databases are skipped, and a missing DB file is logged and skipped. You only set `store_path` to override when necessary.

## 🪵 Logs

`~/.config/opencode/db-prunetor.log` (append-only). Format: `[TIMESTAMP] [LEVEL]: message`.

```bash
tail -f ~/.config/opencode/db-prunetor.log
```

```log
[2026-08-25T12:39:29] [INFO]: Config loaded
[2026-08-25T12:39:29] [INFO]: Initialized
[2026-08-25T12:39:30] [INFO]: Integrity check: ok
[2026-08-25T12:39:32] [INFO]: Pruned rows total: 292947
[2026-08-25T12:39:34] [INFO]: VACUUM + WAL checkpoint done
[2026-08-25T12:39:34] [INFO]: Report — db: 636.8 MB, wal: 0 B, shm: 1.3 MB
[2026-08-25T12:39:34] [INFO]: Maintenance complete
[2026-08-25T12:45:00] [INFO]: Integrity check: ok
[2026-08-25T12:45:00] [INFO]: No prune needed
[2026-08-25T12:45:01] [INFO]: Report — db: 636.8 MB, wal: 0 B, shm: 64.0 KB
[2026-08-25T12:45:01] [INFO]: Maintenance complete
[2026-08-25T13:00:00] [INFO]: Integrity check: ok
[2026-08-25T13:00:00] [INFO]: Another prune already running — skip
[2026-08-25T13:05:00] [INFO]: Integrity check: ok
[2026-08-25T13:05:01] [INFO]: Pruned rows total: 12345
[2026-08-25T13:05:01] [INFO]: Compaction deferred (database in use by another instance): database is locked
[2026-08-25T13:05:02] [INFO]: Report — db: 636.8 MB, wal: 12.0 MB, shm: 1.3 MB
[2026-08-25T13:05:02] [INFO]: Maintenance complete
```

`Another prune already running — skip` means the lock could not be acquired (a live owner, or a lost stale-steal race). `Compaction deferred` means compaction failed — typically because another instance holds the DB — after the prune itself already committed. `WAL checkpoint busy` means another reader held the WAL.

## 💬 Notes

- **Runs on startup, off the backend loop** — the plugin spawns a nested Worker that prunes while you're already using opencode, so startup is never blocked.
- **Health first** — nothing is touched until `PRAGMA integrity_check` returns `ok` for every row.
- **Recency only** — a session is pruned when `time_updated > 0` and older than `data_keep_days`. Sessions with `time_updated = 0` are left alone. Recent sessions are never touched.
- **v1 and v2 together** — both `session` (migrated v1) and `session_v2` (live) are pruned when the tables exist.
- **Correct delete order** — journal, `job`, `automation` and `blob_v2` references are handled before the session delete; `blob` orphans and dangling `parent_id` / `fork_session_id` links are handled after.
- **Your opencode stays untouched** — the plugin works on its own connection with its own pragmas, closed when the job is done.
- **Space is really reclaimed** — `VACUUM` runs when free pages are at least 20% of the file or the database is at least `vacuum_at_gb` with free pages. Otherwise only `PRAGMA optimize` + WAL truncate run.
- **Multi-instance safe** — an exclusive `.prune.lock` next to the DB (created with `wx`, carrying `{ pid, token, created }`) guarantees only one prune at a time. A lock is stale when its record is unreadable, its pid is gone, or it is older than 60 minutes (TTL); a stale lock is renamed aside before the new owner is created. The parent process removes its own lock when the worker exits or errors, and release only happens with the matching token.
- **No residue** — the connection is closed and the lock released in a `finally`, on every path.

Less is more. :)

## 👤 Authors

- Alejandro Carraretto
- Hy3 — assistant model during development

## 📄 License

AGPL-3.0 — version 1.1.34
