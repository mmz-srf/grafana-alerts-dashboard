import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { AuthConfigService } from "./auth-config.service";

const PRUNE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Denylist of logged-out sessions. JWTs are stateless, so "logout" has to be
 * remembered server-side: the session id (`sid`) goes on this list until the
 * longest-lived token of that session would have expired anyway, then the
 * entry is pruned automatically.
 *
 * Held in memory; with AUTH_REVOCATION_FILE it is also written to a small JSON
 * file and reloaded on startup. Per instance: with several replicas a logout
 * only takes effect on the replica that handled it (see docs/AUTHENTICATION.md).
 */
@Injectable()
export class RevocationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RevocationService.name);
  /** sid -> epoch ms until which the entry has to be kept. */
  private readonly revoked = new Map<string, number>();
  private readonly listeners = new Set<(sid: string) => void>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly config: AuthConfigService) {}

  onModuleInit(): void {
    if (!this.config.enabled) return;
    this.load();
    this.timer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** Revokes a session for `ttlSeconds` (must cover the lifetime of its tokens). */
  revoke(sid: string, ttlSeconds: number): void {
    this.revoked.set(sid, Date.now() + ttlSeconds * 1000);
    this.prune();
    this.persist();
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
    for (const [sid, until] of this.revoked) {
      if (until <= now) this.revoked.delete(sid);
    }
  }

  private load(): void {
    const file = this.config.revocationFile;
    if (!file) {
      this.logger.warn(
        "AUTH_REVOCATION_FILE is not set: logged-out sessions are only remembered " +
          "until the next restart (tokens stay valid for their lifetime after a restart).",
      );
      return;
    }
    if (!existsSync(file)) return;
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as Record<
        string,
        number
      >;
      const now = Date.now();
      for (const [sid, until] of Object.entries(data)) {
        if (typeof until === "number" && until > now)
          this.revoked.set(sid, until);
      }
      this.logger.log(
        `Loaded ${this.revoked.size} revoked session(s) from ${file}`,
      );
    } catch (error) {
      // Fail closed rather than silently forgetting revocations.
      throw new Error(
        `Cannot read AUTH_REVOCATION_FILE ${file}: ${(error as Error).message}`,
      );
    }
  }

  private persist(): void {
    const file = this.config.revocationFile;
    if (!file) return;
    try {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.revoked)), {
        mode: 0o600,
      });
      renameSync(tmp, file);
    } catch (error) {
      this.logger.error(
        `Could not write AUTH_REVOCATION_FILE ${file}: ${(error as Error).message}`,
      );
    }
  }
}
