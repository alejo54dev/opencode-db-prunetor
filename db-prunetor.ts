/**
*	db-prunetor.ts
*
*	OpenCode plugin — lightweight maintenance of opencode's SQLite DB
*	(~/.local/share/opencode/opencode.db). Runs on startup in a nested Worker
*	off the backend event loop (workerData marker, never parentPort, to avoid
*	a double run). Verifies integrity, prunes sessions inactive > data_keep_days
*	(ON DELETE CASCADE removes their messages and parts; in v2 the live session
*	table is session_v2, while migrated v1 sessions remain in session — both are
*	pruned; the event journal is swept only for the pruned session ids, and the
*	non-cascade references are cleaned explicitly), refreshes stats, and
*	compacts (VACUUM + WAL truncate) when free pages exceed VACUUM_FREE_PERCENT
*	or the DB is at least vacuum_at_gb with free pages; otherwise it refreshes
*	stats and truncates the WAL (also on a no-prune run). Safe while opencode
*	is live (WAL).
*
*	Install: cp db-prunetor.ts ~/.config/opencode/plugins/db-prunetor.ts
*	Config:  ~/.config/opencode/db-prunetor.jsonc
*	Log:     ~/.config/opencode/db-prunetor.log
*
*	@example ~/.config/opencode/db-prunetor.jsonc
*	{
*		"enabled": true,             // master switch
*		"data_keep_days": 30,        // delete sessions inactive > N days (and all their data)
*		// "store_path":             // optional override db path; auto-detected if omitted
*		"vacuum_at_gb": 1,           // VACUUM when free pages >= 20% or db >= N GB with free pages; 0 disables the size trigger
*		"log_level": "info",         // "silent" | "error" | "info" | "debug"
*	}
*
*	@name db-prunetor
*	@version 1.1.32
*	@author Alejandro Carraretto
*	@assistant Hy3
*	@license AGPL-3.0
*	@compatibility OpenCode v2
*/

import { Plugin } from "@opencode/plugin" ;
import { Database } from "bun:sqlite" ;
import { randomUUID } from "node:crypto" ;
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs" ;
import { homedir } from "node:os" ;
import { isAbsolute, join } from "node:path" ;
import { threadId, workerData, Worker } from "node:worker_threads" ;

// ─── Paths ─────────────────────────────────────────────────────────────────

const CONFIG_DIR  = join( homedir(), ".config", "opencode" ) ;
const CONFIG_FILE = join( CONFIG_DIR, "db-prunetor.jsonc" ) ;
const LOG_FILE    = join( CONFIG_DIR, "db-prunetor.log" ) ;

// ─── Constants ─────────────────────────────────────────────────────────────

const CONFIG : Config =
{
	enabled        : true,
	data_keep_days : 30,
	store_path     : resolveDbPath(),
	log_level      : "info",
	vacuum_at_gb   : 1,
} ;

const LOG_LEVEL =
{
	SILENT : 0,
	ERROR  : 1,
	INFO   : 2,
	DEBUG  : 3
} as const ;

// Reclaim space once free pages exceed this share of the file, even when the
// prune deleted nothing; vacuum_at_gb stays as an absolute-size trigger.
const VACUUM_FREE_PERCENT = 20 ;

// A lock older than this is stale. Worker threads share the process pid, so a
// killed worker cannot be detected with kill(pid, 0); the parent also removes
// its own lock when the worker exits.
const LOCK_TTL_MS = 60 * 60 * 1000 ;

// ─── Interfaces ────────────────────────────────────────────────────────────

interface Config
{
	enabled        : boolean ;
	data_keep_days : number ;
	store_path     : string ;
	log_level      : "silent" | "error" | "info" | "debug" ;
	vacuum_at_gb   : number ;
}

interface PruneWorkerData
{
	dbPrunetorRole? : string ;
	config? : Config ;
	lockToken? : string ;
}

interface LockOwner
{
	pid : number ;
	threadId : number ;
	token : string ;
	created : number ;
}

// ─── Global Helpers ──────────────────────────────────────────────────────────

// Current local datetime as ISO-like string: "2026-07-06T20:30:26"
function timestamp() : string
{
	const utc    = new Date() ;
	const offset = utc.getTimezoneOffset() ;
	const local  = new Date( utc.getTime() - offset * 60 * 1000 ) ;

	return local.toISOString().slice( 0, 19 ) ;
}

// Load config from ~/.config/opencode/db-prunetor.jsonc, fall back to defaults
function loadConfig() : Config
{
	let file : Partial<Config> = {} ;
	let loaded = false ;

	try
	{
		file = Bun.JSONC.parse( readFileSync( CONFIG_FILE, "utf8" ) ) as Partial<Config> ;
		loaded = true ;
	}
	catch
	{
		log( LOG_LEVEL.ERROR, `Config not found or parse error at ${ CONFIG_FILE }` ) ;
	}

	Object.assign( CONFIG, file ) ;

	CONFIG.data_keep_days = Math.max( 1, CONFIG.data_keep_days ) ;
	CONFIG.store_path     = file.store_path ? resolvePath( String( file.store_path ) ) : resolveDbPath() ;

	log( LOG_LEVEL.INFO, loaded ? "Config loaded" : "Config loaded (defaults)" ) ;

	return CONFIG ;
}

// Append timestamped entry to ~/.config/opencode/db-prunetor.log
function log( level : number, message : string ) : void
{
	const min = LOG_LEVEL[ ( CONFIG.log_level ?? "info" ).toUpperCase() ] ?? LOG_LEVEL.ERROR ;

	if ( level > min ) return ;

	const label = Object.keys( LOG_LEVEL )[ level ] ?? "" ;

	try
	{
		appendFileSync( LOG_FILE, `[${ timestamp() }] [${ label }]: ${ message }\n` ) ;
	}
	catch {}
}

// Remove a lock only when it still belongs to this token. The parent uses it
// when the maintenance worker exits or crashes, because worker threads share
// the process pid and would otherwise leave the lock behind.
function releaseOwnLock( lock : string, token : string ) : void
{
	try
	{
		const owner = JSON.parse( readFileSync( lock, "utf-8" ) ) as Partial<LockOwner> ;

		if ( owner.token == token ) rmSync( lock, { force : true } ) ;
	}
	catch {}
}

// Expand a leading "~" to the user's home directory
function resolvePath( p : string ) : string
{
	if ( p.startsWith( "~" ) )
		p = join( homedir(), p.slice( 1 ) ) ;

	return p ;
}

// opencode's data directory: $XDG_DATA_HOME/opencode or ~/.local/share/opencode
function dataDir() : string
{
	return process.env.XDG_DATA_HOME
		? join( process.env.XDG_DATA_HOME, "opencode" )
		: join( homedir(), ".local", "share", "opencode" ) ;
}

// Mirror opencode's own DB-path resolution (its internal G4()):
// OPENCODE_DB env wins (absolute / :memory: as-is, else relative to data dir);
// otherwise the stable default <dataDir>/opencode.db.
function resolveDbPath() : string
{
	const env = process.env.OPENCODE_DB ;

	if ( env )
	{
		if ( env == ":memory:" || isAbsolute( env ) ) return env ;

		return join( dataDir(), env ) ;
	}

	return join( dataDir(), "opencode.db" ) ;
}

// Human-readable size of a file, or "absent" if missing
function fileSize( p : string ) : string
{
	try
	{
		if ( ! existsSync( p ) ) return "absent" ;

		const bytes = statSync( p ).size ;

		if ( bytes < 1024 ) return `${bytes} B` ;
		if ( bytes < 1024 * 1024 ) return `${( bytes / 1024 ).toFixed( 1 ) } KB` ;
		if ( bytes < 1024 * 1024 * 1024 ) return `${( bytes / ( 1024 * 1024 ) ).toFixed( 1 ) } MB` ;

		return `${( bytes / ( 1024 * 1024 * 1024 ) ).toFixed( 2 ) } GB` ;
	}
	catch
	{
		return "?" ;
	}
}

// ─── DbPrunetor ────────────────────────────────────────────────────────────

// Controller class: holds all plugin state and logic.
class DbPrunetor
{
	private config : Config ;
	private db : Database | null = null ;
	private lockToken : string ;

	// Initialize: store config, no side effects, no DB open
	constructor( config : Config, lockToken : string = randomUUID() )
	{
		this.config = config ;
		this.lockToken = lockToken ;
	}

	// Open the database on this ephemeral connection. Every performance and
	// safety pragma lives here so connect() is the single source of truth for
	// connection settings; they survive reconnects and are reinforced by the
	// final VACUUM.
	protected connect( path : string ) : void
	{
		this.db = new Database( path ) ;
		this.db.exec(
			`PRAGMA journal_mode = WAL ;
			 PRAGMA synchronous  = NORMAL ;
			 PRAGMA busy_timeout = 5000 ;
			 PRAGMA foreign_keys = ON ;
			 PRAGMA temp_store   = FILE ;
			 PRAGMA cache_size   = -16384 ;`
		) ;
	}

	// Close the database and release the connection
	protected disconnect() : void
	{
		try { this.db?.close() ; } catch {}
		this.db = null ;
	}

	// Integrity gate — never mutate a suspect database
	protected integrityOk() : boolean
	{
		const rows = this.db!.prepare( "PRAGMA integrity_check" ).all() as Array<{ integrity_check : string }> ;
		const ok   = rows.length > 0 && rows.every( r => r.integrity_check == "ok" ) ;

		if ( ok )
			log( LOG_LEVEL.INFO, "Integrity check: ok" ) ;
		else
			log( LOG_LEVEL.ERROR, `Integrity check FAILED — aborting: ${ JSON.stringify( rows ) }` ) ;

		return ok ;
	}

	// True when a table is present in this database
	protected hasTable( name : string ) : boolean
	{
		const row = this.db!.prepare(
			"SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?"
		).get( name ) as { ok? : number } | null ;

		return !! row ;
	}

	// SQL predicate selecting the sessions that this run will prune.
	protected cutoffPredicate( days : number ) : string
	{
		return `time_updated > 0 AND time_updated < strftime( '%s', 'now', '-' || ${ days } || ' days' ) * 1000` ;
	}

	// Build the prune statements for the tables that actually exist. v2 keeps
	// the live sessions in session_v2 while sessions migrated from v1 stay in
	// session; both cascade to their messages and parts. Projects are never
	// deleted: opencode keeps the current project row alive for session
	// creation, and dropping an empty one breaks new sessions with FK errors.
	protected pruneStatements( days : number ) : string[]
	{
		const where = this.cutoffPredicate( days ) ;
		const statements : string[] = [] ;
		const pruned = [ "session", "session_v2" ].filter( t => this.hasTable( t ) ) ;

		// Session ids this run prunes. Every statement that targets a pruned
		// session must run BEFORE the DELETE FROM session statements, otherwise
		// the subquery is already empty and jobs, automations and blobs survive
		// pointing at a deleted session.
		const ids = pruned.map( t => `SELECT id FROM ${ t } WHERE ${ where }` ) ;
		const idList = ids.join( " UNION " ) ;

		// The event journal has no FK to the session tables; delete only the
		// aggregates owned by the sessions being pruned. A blanket "not in any
		// session" would also wipe project-level aggregates such as
		// worktree.resolved.
		if ( ids.length && this.hasTable( "event_sequence" ) )
			statements.push(
				`DELETE FROM event_sequence WHERE aggregate_id IN ( ${ idList } ) ;`
			) ;

		// Non-FK references to sessions.
		if ( ids.length && this.hasTable( "job" ) )
			statements.push(
				`DELETE FROM job WHERE session_id IN ( ${ idList } ) OR child_session_id IN ( ${ idList } ) ;`
			) ;

		if ( ids.length && this.hasTable( "automation" ) )
			statements.push(
				`UPDATE automation SET session_id = NULL, last_message_id = NULL WHERE session_id IN ( ${ idList } ) ;`
			) ;

		if ( ids.length && this.hasTable( "blob_v2" ) )
			statements.push(
				`DELETE FROM blob_v2 WHERE session_id IN ( ${ idList } ) ;`
			) ;

		// Delete the sessions last: the FK cascade removes their messages,
		// parts, inbox and blob_ref rows. Then clear dangling parent/fork links.
		for ( const table of pruned )
		{
			statements.push( `DELETE FROM ${ table } WHERE ${ where } ;` ) ;

			if ( table == "session_v2" )
			{
				statements.push(
					`UPDATE session_v2 SET parent_id = NULL WHERE parent_id IS NOT NULL AND parent_id NOT IN ( SELECT id FROM session_v2 ) ;`
				) ;
				statements.push(
					`UPDATE session_v2 SET fork_session_id = NULL WHERE fork_session_id IS NOT NULL AND fork_session_id NOT IN ( SELECT id FROM session_v2 ) ;`
				) ;
			}
			else
				statements.push(
					`UPDATE ${ table } SET parent_id = NULL WHERE parent_id IS NOT NULL AND parent_id NOT IN ( SELECT id FROM ${ table } ) ;`
				) ;
		}

		// blob_ref cascades from session_v2, but the raw blob does not: after
		// the prune it stays behind with no reference. Run after the session
		// deletes (so the refs are gone) and only for old rows, so an upload in
		// progress (blob written, ref not yet inserted) survives.
		if ( this.hasTable( "blob" ) && this.hasTable( "blob_ref" ) )
		{
			const cutoff = `strftime( '%s', 'now', '-' || ${ days } || ' days' ) * 1000` ;

			statements.push(
				`DELETE FROM blob
				 WHERE time_created < ${ cutoff }
				   AND hash NOT IN ( SELECT hash FROM blob_ref ) ;`
			) ;
		}

		return statements ;
	}

	// One transaction. Foreign-key cascade removes the messages, parts and
	// instruction rows of each pruned session; the event journal and the non-FK
	// references are handled by pruneStatements. Projects are never touched.
	protected prune( days : number ) : number
	{
		const before = ( this.db!.prepare( "SELECT total_changes() AS c" ).get() as { c : number } ).c ;

		const statements = this.pruneStatements( days ) ;

		this.db!.exec( `BEGIN ; ${ statements.join( "\n" ) } COMMIT ;` ) ;

		return ( this.db!.prepare( "SELECT total_changes() AS c" ).get() as { c : number } ).c - before ;
	}

	// True when the free-page share or the absolute size justifies a VACUUM.
	// Free pages pile up after deletes and are never reused for a smaller file,
	// so the share matters even when this run pruned nothing.
	protected needsVacuum() : boolean
	{
		const pages = this.db!.prepare( "PRAGMA page_count" ).get() as { page_count : number } ;
		const free  = this.db!.prepare( "PRAGMA freelist_count" ).get() as { freelist_count : number } ;

		const freePercent = pages.page_count > 0
			? ( free.freelist_count / pages.page_count ) * 100
			: 0 ;

		const dbBytes = ( () =>
		{
			try { return statSync( this.config.store_path ).size ; }
			catch { return 0 ; }
		} )() ;

		const threshold = this.config.vacuum_at_gb * 1024 * 1024 * 1024 ;
		const sizeTrigger = threshold > 0 && dbBytes >= threshold && free.freelist_count > 0 ;
		const needed    = freePercent >= VACUUM_FREE_PERCENT || sizeTrigger ;

		log( LOG_LEVEL.DEBUG,
			`Vacuum check | free: ${ freePercent.toFixed( 1 ) }% (${ free.freelist_count }/${ pages.page_count }) | ` +
			`size: ${ fileSize( this.config.store_path ) } | needed: ${ needed }` ) ;

		return needed ;
	}

	// Reclaim space — but only when no other instance holds the DB. opencode
	// may run several instances sharing one DB over WAL; a closing instance
	// must not block or fail while siblings are live. VACUUM runs with a short
	// busy_timeout so a busy DB (another instance) fails fast and defers
	// instead of blocking; skipped when neither the free share nor the size
	// justifies it, in which case stats are refreshed and the WAL truncated.
	protected compact() : void
	{
		try
		{
			this.db!.exec( "PRAGMA busy_timeout = 1000" ) ;

			if ( this.needsVacuum() )
			{
				this.db!.exec( "VACUUM" ) ;
				this.db!.exec( "PRAGMA optimize" ) ;
				this.checkpoint() ;

				log( LOG_LEVEL.INFO, "VACUUM + WAL checkpoint done" ) ;
			}
			else
			{
				this.db!.exec( "PRAGMA optimize" ) ;
				this.checkpoint() ;

				log( LOG_LEVEL.DEBUG, "VACUUM skipped | free pages below threshold" ) ;
			}
		}
		catch ( err )
		{
			log( LOG_LEVEL.INFO, `Compaction deferred (database in use by another instance): ${ ( err as Error ).message }` ) ;
		}
	}

	// Run a truncating WAL checkpoint and report whether it was blocked.
	protected checkpoint() : void
	{
		const result = this.db!.prepare( "PRAGMA wal_checkpoint(TRUNCATE)" ).get() as
			{ busy : number; log : number; checkpointed : number } ;

		if ( result?.busy )
			log( LOG_LEVEL.INFO, "WAL checkpoint busy | another reader holds the WAL" ) ;
	}

	// Log database / wal / shm sizes (emitted after a real prune)
	protected report() : void
	{
		const dbPath = this.config.store_path ;

		log( LOG_LEVEL.INFO,
			`Report — db: ${ fileSize( dbPath ) }, ` +
			`wal: ${ fileSize( dbPath + "-wal" ) }, ` +
			`shm: ${ fileSize( dbPath + "-shm" ) }`
		) ;
	}

	// Read and validate the lock owner record.
	protected lockOwner( lock : string ) : LockOwner | null
	{
		try
		{
			const owner = JSON.parse( readFileSync( lock, "utf-8" ) ) as Partial<LockOwner> ;

			if ( typeof owner.pid != "number" || typeof owner.token != "string" || typeof owner.created != "number" )
				return null ;

			return owner as LockOwner ;
		}
		catch
		{
			return null ;
		}
	}

	// A lock is stale when its owner PID is gone, the record is unreadable, or
	// it outlived LOCK_TTL_MS. Worker threads share the process pid, so the TTL
	// is what recovers a lock left by a killed worker in a live process.
	protected isStale( lock : string ) : boolean
	{
		const owner = this.lockOwner( lock ) ;

		if ( ! owner ) return true ;
		if ( Date.now() - owner.created > LOCK_TTL_MS ) return true ;

		try
		{
			process.kill( owner.pid, 0 ) ;
			return false ;
		}
		catch ( err )
		{
			return ( err as NodeJS.ErrnoException ).code !== "EPERM" ;
		}
	}

	// Atomic single-instance guard: exclusive-create (wx). A stale lock is
	// renamed aside before the new owner is created, so two stealers cannot
	// both acquire it.
	protected acquireLock( lock : string ) : boolean
	{
		const payload = JSON.stringify( {
			pid : process.pid ,
			threadId ,
			token : this.lockToken ,
			created : Date.now() ,
		} ) ;

		try
		{
			writeFileSync( lock, payload, { flag : "wx" } ) ;
			return true ;
		}
		catch
		{
			if ( ! this.isStale( lock ) )
			{
				log( LOG_LEVEL.INFO, "Another prune already running — skip" ) ;
				return false ;
			}

			const stale = `${ lock }.stale.${ this.lockToken }` ;

			try
			{
				renameSync( lock, stale ) ;
				rmSync( stale, { force : true } ) ;
			}
			catch {}

			try
			{
				writeFileSync( lock, payload, { flag : "wx" } ) ;
				return true ;
			}
			catch {}

			log( LOG_LEVEL.INFO, "Another prune already running — skip" ) ;
			return false ;
		}
	}

	// Release the guard only when this run still owns the token.
	protected releaseLock( lock : string ) : void
	{
		const owner = this.lockOwner( lock ) ;

		if ( ! owner || owner.token != this.lockToken ) return ;

		rmSync( lock, { force : true } ) ;
	}

	// Orchestrate maintenance on an open connection: a linear pipeline of
	// small stages, each a method above. Cleanup (close + release lock) lives
	// only in the finally, so every early return leaves no residue behind.
	public async run() : Promise<void>
	{
		const dbPath = this.config.store_path ;
		const lock   = dbPath + ".prune.lock" ;

		let completed = false ;
		let locked = false ;

		try
		{
			if ( dbPath == ":memory:" )
			{
				log( LOG_LEVEL.INFO, "In-memory database — skipping" ) ;
				return ;
			}

			if ( ! existsSync( dbPath ) )
			{
				log( LOG_LEVEL.ERROR, `Database not found at ${ dbPath } — skipping` ) ;
				return ;
			}

			this.connect( dbPath ) ;

			if ( ! this.integrityOk() ) return ;

			if ( ! this.acquireLock( lock ) ) return ;
			locked = true ;

			const deleted = this.prune( this.config.data_keep_days ) ;

			if ( deleted === 0 )
				log( LOG_LEVEL.INFO, "No prune needed" ) ;
			else
				log( LOG_LEVEL.INFO, `Pruned rows total: ${ deleted }` ) ;

			this.compact() ;
			this.report() ;
			completed = true ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `Maintenance failed: ${( err as Error ).message }` ) ;
		}
		finally
		{
			this.disconnect() ;
			if ( locked ) this.releaseLock( lock ) ;
		}

		if ( completed ) log( LOG_LEVEL.INFO, "Maintenance complete" ) ;
	}
}

// ─── Prune worker entry ─────────────────────────────────────────────────────

// opencode runs plugins inside its backend Bun Worker, so `parentPort` is
// defined there too — using it as a trigger would run maintenance in BOTH the
// plugin thread and the nested worker we spawn (double execution). Instead we
// spawn a nested Worker carrying a workerData marker and run maintenance ONLY
// when that marker is present. The nested Worker keeps the synchronous VACUUM
// off opencode's backend event loop, so startup never freezes.
const wd = workerData as PruneWorkerData ;
const IS_PRUNE_WORKER = wd?.dbPrunetorRole == "prune" ;

if ( IS_PRUNE_WORKER )
{
	if ( wd.config ) Object.assign( CONFIG, wd.config ) ;

	const inst = new DbPrunetor( wd.config ?? loadConfig(), wd.lockToken ) ;
	void inst.run() ;
}

// ─── Plugin ────────────────────────────────────────────────────────────────

// Plugin entry: orchestration only. Spawns the prune Worker (off the backend
// event loop) so the heavy VACUUM never blocks startup. The returned cleanup
// terminates the worker when the plugin unloads.
export default Plugin.define( {
	id : "db-prunetor" ,
	async setup() : Promise< () => void >
	{
		const opts = loadConfig() ;

		if ( ! opts.enabled )
		{
			log( LOG_LEVEL.INFO, "Disabled" ) ;
			return () => {} ;
		}

		log( LOG_LEVEL.INFO, "Initialized" ) ;

		let worker : Worker | null = null ;
		const lock   = opts.store_path + ".prune.lock" ;
		const token  = randomUUID() ;

		try
		{
			worker = new Worker( new URL( import.meta.url ), {
				workerData : { dbPrunetorRole : "prune", config : opts, lockToken : token } ,
			} ) ;

			worker.on( "exit", () => releaseOwnLock( lock, token ) ) ;
			worker.on( "error", ( err ) =>
			{
				log( LOG_LEVEL.ERROR, `Pruning worker error: ${ err.message }` ) ;
				releaseOwnLock( lock, token ) ;
			} ) ;
		}
		catch ( err )
		{
			log( LOG_LEVEL.ERROR, `Pruning failed: ${ ( err as Error ).message }` ) ;
		}

		return () =>
		{
			try { void worker?.terminate() ; } catch {}
		} ;
	}
} ) ;

// ─── END ──────────────────────────────────────────────────────────────
