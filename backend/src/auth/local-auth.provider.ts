import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { AuthConfigService } from './auth-config.service';
import { AuthProvider, AuthProviderInfo, SessionUser } from './auth.types';
import { hashPasswordSync, parsePasswordHash, verifyPassword } from './password';

interface LocalUser {
  username: string;
  passwordHash: string;
  name?: string;
}

const FAILED_LOGIN_DELAY_MS = 1000;
/** Longer inputs are rejected before hashing so they can't be used to burn CPU. */
const MAX_INPUT_LENGTH = 1024;

/**
 * Username/password login for a handful of users defined in the AUTH_USERS
 * env var (JSON array, typically from a Kubernetes Secret). No database:
 * changing users means changing the secret and restarting the pod.
 *
 *   AUTH_USERS='[{"username":"ops","passwordHash":"scrypt:...","name":"Ops Team"}]'
 *
 * Generate hashes with `npm run -s hash-password --workspace=backend`.
 */
@Injectable()
export class LocalAuthProvider implements AuthProvider {
  readonly id = 'local';
  private readonly logger = new Logger(LocalAuthProvider.name);
  /** Keyed by lower-cased username, which is also the session user id. */
  private readonly users = new Map<string, LocalUser>();
  /** Verified against for unknown usernames so timing doesn't reveal which users exist. */
  private readonly dummyHash = hashPasswordSync(randomBytes(16).toString('hex'));

  constructor(config: ConfigService, authConfig: AuthConfigService) {
    const raw = config.get<string>('AUTH_USERS', '').trim();
    if (!raw) return;

    try {
      for (const user of parseUsers(raw)) {
        this.users.set(user.username.toLowerCase(), user);
      }
      this.logger.log(`Loaded ${this.users.size} local user(s)`);
    } catch (error) {
      const message = `Invalid AUTH_USERS: ${(error as Error).message}`;
      if (authConfig.enabled) throw new Error(message);
      this.logger.warn(message);
    }
  }

  isConfigured(): boolean {
    return this.users.size > 0;
  }

  describe(): AuthProviderInfo {
    return { id: this.id, type: 'password', label: 'Username and password' };
  }

  isUserActive(userId: string): boolean {
    return this.users.has(userId);
  }

  async authenticate(
    username: unknown,
    password: unknown,
  ): Promise<SessionUser | null> {
    if (typeof username !== 'string' || typeof password !== 'string') {
      return null;
    }
    if (username.length > MAX_INPUT_LENGTH || password.length > MAX_INPUT_LENGTH) {
      return null;
    }

    const id = username.trim().toLowerCase();
    const user = this.users.get(id);
    const valid = await verifyPassword(
      password,
      user?.passwordHash ?? this.dummyHash,
    );

    if (!user || !valid) {
      // Only known usernames are logged: people sometimes type their password
      // into the username field and it must not end up in the logs.
      this.logger.warn(
        user
          ? `Failed login for user "${id}"`
          : 'Failed login for an unknown username',
      );
      // Slows down password guessing without locking anyone out.
      await new Promise((r) => setTimeout(r, FAILED_LOGIN_DELAY_MS));
      return null;
    }

    this.logger.log(`User "${id}" logged in`);
    return { id, name: user.name || user.username, provider: this.id };
  }
}

function parseUsers(raw: string): LocalUser[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('expected a JSON array of {username, passwordHash, name?}');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('expected a JSON array of {username, passwordHash, name?}');
  }

  const seen = new Set<string>();
  return parsed.map((entry, index) => {
    const { username, passwordHash, name } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof username !== 'string' || !username.trim()) {
      throw new Error(`entry ${index}: "username" is missing`);
    }
    if (typeof passwordHash !== 'string' || !parsePasswordHash(passwordHash)) {
      throw new Error(
        `user "${username}": "passwordHash" is missing or not a valid scrypt hash`,
      );
    }
    if (name !== undefined && typeof name !== 'string') {
      throw new Error(`user "${username}": "name" must be a string`);
    }
    const key = username.trim().toLowerCase();
    if (seen.has(key)) {
      throw new Error(`user "${username}" is defined more than once`);
    }
    seen.add(key);
    return { username: username.trim(), passwordHash, name: name as string | undefined };
  });
}
