import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'fs';
import { open, rename, unlink } from 'fs/promises';
import { dirname, join } from 'path';
import { AuthConfigService } from './auth-config.service';

const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
/** Writes are coalesced: any number of logouts within this window cost one file write. */
const PERSIST_DEBOUNCE_MS = 500;
const PERSIST_RETRY_MS = 10_000;
/**
 * Soft limit for the denylist. Live entries are never dropped (that would
 * un-revoke a session); above the limit only a warning is logged.
 */
const MAX_ENTRIES = 10_000;
const OVERFLOW_WARN_INTERVAL_MS = 60 * 1000;

/**
 * Denylist of logged-out sessions. JWTs are stateless, so "logout" has to be
 * remembered server-side: the session id (`sid`) goes on this list until the
 * longest-lived token of that session would have expired anyway, then the
 * entry is pruned automatically.
 *
 * Held in memory; with AUTH_REVOCATION_FILE it is also written to a small JSON
 * file and reloaded on startup. Single instance only: with several replicas a
 * logout only takes effect on the replica that handled it, and replicas
 * sharing the file would overwrite each other's entries
 * (see docs/AUTHENTICATION.md).
 *
 * Failure policy for the file:
 *  - empty, malformed or not a JSON object: moved aside to
 *    `<file>.corrupt-<timestamp>`, start empty, log a loud warning. Refusing
 *    to start would only crash-loop the pod on something an operator has to
 *    fix by hand anyway; the cost is that logouts recorded in the lost file
 *    stop being enforced (rotate AUTH_SESSION_SECRET if that matters).
 *  - the directory is not writable, or the file can't be read (EACCES, EISDIR,
 *    I/O error): refuse to start. This is a deployment error, silently
 *    running without persistence would be wrong.
 *  - a failed write at runtime is logged, the in-memory list keeps working and
 *    the write is retried with the next change.
 */
@Injectable()
export class RevocationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RevocationService.name);
  /** sid -> epoch ms until which the entry has to be kept. */
  private readonly revoked = new Map<string, number>();
  private readonly listeners = new Set<(sid: string) => void>();
  private timer?: NodeJS.Timeout;
  private persistTimer?: NodeJS.Timeout;
  private dirty = false;
  private writing?: Promise<void>;
  private closed = false;
  private lastOverflowWarning = 0;

  constructor(private readonly config: AuthConfigService) {}

  onModuleInit(): void {
    if (!this.config.enabled) return;
    this.load();
    this.timer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
    clearTimeout(this.persistTimer);
    this.closed = true;
    // Shutdown: write the final state synchronously (an asynchronous write that
    // is still running will notice `closed` and leave the file alone).
    if (this.dirty || this.writing) this.writeSnapshotSync();
  }

  /**
   * Revokes a session until `untilMs` (epoch ms), which must be at least the
   * expiry of every token the session can have. An existing entry is only
   * ever extended.
   */
  revoke(sid: string, untilMs: number): void {
    this.revoked.set(sid, Math.max(untilMs, this.revoked.get(sid) ?? 0));
    this.prune();
    this.warnIfOverLimit();
    this.schedulePersist();
    for (const listener of this.listeners) {
      try {
        listener(sid);
      } catch (error) {
        this.logger.error(
          `Revocation listener failed: ${(error as Error).message}`,
        );
      }
    }
  }

  isRevoked(sid: string): boolean {
    const until = this.revoked.get(sid);
    if (until === undefined) return false;
    if (until <= Date.now()) {
      this.revoked.delete(sid);
      return false;
    }
    return true;
  }

  /** Called synchronously on every new revocation (e.g. to close websockets). */
  onRevoked(listener: (sid: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private prune(): void {
    const now = Date.now();
    let removed = false;
    for (const [sid, until] of this.revoked) {
      if (until <= now) {
        this.revoked.delete(sid);
        removed = true;
      }
    }
    if (removed) this.schedulePersist();
  }

  private warnIfOverLimit(): void {
    const now = Date.now();
    if (
      this.revoked.size <= MAX_ENTRIES ||
      now - this.lastOverflowWarning < OVERFLOW_WARN_INTERVAL_MS
    ) {
      return;
    }
    this.lastOverflowWarning = now;
    this.logger.error(
      `Revocation list has ${this.revoked.size} live entries (soft limit ${MAX_ENTRIES}). ` +
        'Live entries are never evicted, so memory and the revocation file keep growing; ' +
        'is something logging in and out in a loop?',
    );
  }

  // --- persistence --------------------------------------------------------

  private load(): void {
    const file = this.config.revocationFile;
    if (!file) {
      this.logger.warn(
        'AUTH_REVOCATION_FILE is not set: logged-out sessions are only remembered ' +
          'until the next restart (tokens stay valid for their lifetime after a restart).',
      );
      return;
    }
    this.probeWritable(file);

    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      // Fail closed: we can't tell what was revoked.
      throw new Error(
        `Cannot read AUTH_REVOCATION_FILE ${file}: ${(error as Error).message}`,
      );
    }

    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      this.quarantine(file, text.trim() ? 'is not a JSON object' : 'is empty');
      return;
    }

    const now = Date.now();
    let skipped = 0;
    for (const [sid, until] of Object.entries(data)) {
      if (typeof until === 'number' && Number.isFinite(until)) {
        if (until > now) this.revoked.set(sid, until);
      } else {
        skipped++;
      }
    }
    if (skipped) {
      this.logger.warn(`Ignored ${skipped} malformed entr(ies) in ${file}`);
    }
    this.logger.log(
      `Loaded ${this.revoked.size} revoked session(s) from ${file}`,
    );
  }

  /** Moves an unusable file aside and carries on with an empty list. */
  private quarantine(file: string, why: string): void {
    const backup = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    let moved = `moved to ${backup}`;
    try {
      renameSync(file, backup);
    } catch (error) {
      moved = `could NOT be moved aside (${(error as Error).message}) and will be overwritten`;
    }
    this.logger.error(
      `AUTH_REVOCATION_FILE ${file} ${why}: starting with an EMPTY revocation list, ` +
        `file ${moved}. Sessions that were logged out before are valid again until ` +
        'their tokens expire; rotate AUTH_SESSION_SECRET if that is not acceptable.',
    );
  }

  /** Fails startup with a clear message if the revocation file can't be written. */
  private probeWritable(file: string): void {
    const dir = dirname(file);
    const probe = join(dir, `.revocation-probe-${process.pid}`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(probe, '');
      unlinkSync(probe);
    } catch (error) {
      throw new Error(
        `AUTH_REVOCATION_FILE is set to ${file} but its directory ${dir} is not writable ` +
          `(${(error as Error).message}). Mount a writable volume there (on Kubernetes: ` +
          'persistence.enabled with fsGroup matching the container user) or unset the variable.',
      );
    }
  }

  private schedulePersist(delayMs = PERSIST_DEBOUNCE_MS): void {
    if (!this.config.revocationFile || this.closed) return;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush();
    }, delayMs);
    this.persistTimer.unref();
  }

  private serialize(): string {
    return JSON.stringify(Object.fromEntries(this.revoked));
  }

  private tmpName(file: string, suffix = 'tmp'): string {
    return `${file}.${process.pid}.${suffix}`;
  }

  /** Asynchronous so a slow volume can't stall request handling; one write at a time. */
  private async flush(): Promise<void> {
    if (this.writing) {
      await this.writing; // the running write re-schedules if we are still dirty
      return;
    }
    const file = this.config.revocationFile;
    this.dirty = false;
    const tmp = this.tmpName(file);
    let failed = false;
    this.writing = (async () => {
      try {
        const handle = await open(tmp, 'w', 0o600);
        try {
          await handle.writeFile(this.serialize());
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (this.closed) {
          await unlink(tmp).catch(() => undefined);
          return;
        }
        await rename(tmp, file);
      } catch (error) {
        failed = true;
        this.dirty = true;
        await unlink(tmp).catch(() => undefined);
        this.logger.error(
          `Could not write AUTH_REVOCATION_FILE ${file}: ${(error as Error).message}`,
        );
      }
    })();
    await this.writing;
    this.writing = undefined;
    // Changes made meanwhile are written next; after a failure wait longer
    // so a broken volume doesn't produce an error every half second.
    if (this.dirty) this.schedulePersist(failed ? PERSIST_RETRY_MS : PERSIST_DEBOUNCE_MS);
  }

  private writeSnapshotSync(): void {
    const file = this.config.revocationFile;
    const tmp = this.tmpName(file, 'final.tmp');
    try {
      const fd = openSync(tmp, 'w', 0o600);
      try {
        writeSync(fd, this.serialize());
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
      this.dirty = false;
    } catch (error) {
      this.logger.error(
        `Could not write AUTH_REVOCATION_FILE ${file}: ${(error as Error).message}`,
      );
    }
  }
}
