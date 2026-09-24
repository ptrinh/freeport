/**
 * Key/value storage abstraction. Native uses expo-secure-store (keychain).
 * The web build swaps in kv.web.ts (localStorage) automatically via Metro's
 * platform resolution.
 *
 * iOS keychain accessibility: items are written AFTER_FIRST_UNLOCK so reads
 * from background work (push handlers, resume races, timers firing while the
 * device locks) don't fail with "User interaction is not allowed" — the
 * default WHEN_UNLOCKED class is unreadable whenever the device is locked
 * (GlitchTip #371). Items written by older builds keep their WHEN_UNLOCKED
 * class (SecItemUpdate never changes kSecAttrAccessible), so each key is
 * migrated once — delete + re-add — after a successful foreground read or on
 * its next write. A read that still hits a locked keychain waits for the app to
 * become active and retries instead of throwing.
 */
import * as SecureStore from 'expo-secure-store';
import { AppState, Platform } from 'react-native';

// Profile isolation is a web-only debug aid (see kv.web.ts). On native there is
// no URL, so these are no-ops kept here only so cross-platform imports type-check.
export function profileId(): string { return ''; }
export function storagePrefix(): string { return ''; }
export function storageKey(key: string): string { return key; }

const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

/** Persisted list of keys already re-written with AFTER_FIRST_UNLOCK. */
const MIGRATED_KEY = 'freeport.kv.afu.v1';
const needsMigration = Platform.OS === 'ios';

/** errSecInteractionNotAllowed (-25308): keychain item is locked right now. */
export function isKeychainLockedError(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? '')}` : String(e);
  return /User interaction is not allowed|errSecInteractionNotAllowed|-25308/.test(msg);
}

/** Resolves once the app is (or becomes) active; if it already is, after a
 *  short delay so a lock/unlock transition can settle. */
function whenActive(): Promise<void> {
  return new Promise((resolve) => {
    if (AppState.currentState === 'active') { setTimeout(resolve, 1000); return; }
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') { sub.remove(); resolve(); }
    });
  });
}

/** Run a keychain op; on a locked-keychain error wait for foreground and retry
 *  (bounded) rather than surfacing the error to callers / Sentry. */
async function withUnlockRetry<T>(op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (e) {
      if (!isKeychainLockedError(e) || attempt >= 3) throw e;
      await whenActive();
    }
  }
}

// Per-key serialization so a migration (read → delete → re-add) can never
// interleave with a concurrent kvSet/kvDelete and resurrect a stale value.
const locks = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, op: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(op);
  locks.set(key, next);
  next.catch(() => {}).then(() => { if (locks.get(key) === next) locks.delete(key); });
  return next;
}

let migrated: Promise<Set<string>> | null = null;
function migratedKeys(): Promise<Set<string>> {
  if (!migrated) {
    migrated = SecureStore.getItemAsync(MIGRATED_KEY, OPTS)
      .then((raw) => new Set<string>(raw ? (JSON.parse(raw) as string[]) : []))
      .catch(() => { migrated = null; return new Set<string>(); });
  }
  return migrated;
}
async function markMigrated(key: string): Promise<void> {
  const set = await migratedKeys();
  if (set.has(key)) return;
  set.add(key);
  // The marker is new in this build, so it is always created with OPTS.
  await SecureStore.setItemAsync(MIGRATED_KEY, JSON.stringify([...set]), OPTS);
}

/** Write value with AFTER_FIRST_UNLOCK. Items from older builds must be
 *  deleted first: SecItemUpdate keeps the existing accessibility class. */
async function writeFresh(key: string, value: string): Promise<void> {
  if (needsMigration && !(await migratedKeys()).has(key)) {
    await SecureStore.deleteItemAsync(key, OPTS);
    try {
      await SecureStore.setItemAsync(key, value, OPTS);
    } catch (e) {
      // Never leave the key deleted (it may be the identity key): fall back to
      // the default class so the value survives, then surface the error.
      await SecureStore.setItemAsync(key, value).catch(() => {});
      throw e;
    }
    markMigrated(key).catch(() => {});
    return;
  }
  await SecureStore.setItemAsync(key, value, OPTS);
}

export async function kvGet(key: string): Promise<string | null> {
  const value = await withUnlockRetry(() => SecureStore.getItemAsync(key, OPTS));
  if (value != null && needsMigration && AppState.currentState === 'active') {
    migratedKeys().then((set) => {
      if (set.has(key)) return;
      return serialized(key, async () => {
        // Re-read under the lock: a kvSet/kvDelete may have landed meanwhile.
        const cur = await SecureStore.getItemAsync(key, OPTS);
        if (cur == null || (await migratedKeys()).has(key)) return;
        await withUnlockRetry(() => writeFresh(key, cur));
      });
    }).catch(() => { /* best-effort; retried on the next read */ });
  }
  return value;
}

export async function kvSet(key: string, value: string): Promise<void> {
  await serialized(key, () => withUnlockRetry(() => writeFresh(key, value)));
}

export async function kvDelete(key: string): Promise<void> {
  await serialized(key, () => withUnlockRetry(() => SecureStore.deleteItemAsync(key, OPTS)));
}
