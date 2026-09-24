/**
 * SimplePool with nostr-tools' relay rejection quirks patched (GlitchTip #407,
 * "Non-Error promise rejection captured with value: connection failed").
 *
 * nostr-tools' AbstractRelay (2.x) rejects its connection promise with bare
 * strings ("connection failed", "connection timed out"), and `send()` chains
 * `connectionPromise.then(...)` with no rejection handler — so any message
 * queued while a (re)connect is in flight becomes an unhandled rejection of a
 * string when that socket errors. The library can't be edited here and the
 * relay class is inlined into the pool bundle (not reachable via
 * 'nostr-tools/abstract-relay'), so the shared relay prototype is patched once
 * from the first relay this pool creates:
 *   - connect() rejects with an Error (callers still see the same message);
 *   - send() swallows the failed-connection branch: the connect() caller and
 *     the relay's own close handling already deal with the failure.
 *
 * Drop-in: `import { SimplePool } from './pool'` instead of 'nostr-tools/pool'.
 */
import { SimplePool as BasePool } from 'nostr-tools/pool';

type RelayInternals = {
  connect(opts?: unknown): Promise<void>;
  send(message: string): Promise<void>;
  connectionPromise?: Promise<void>;
  ws?: { send(message: string): void };
};

const PATCHED = Symbol.for('freeport.relayPatched');

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(typeof e === 'string' ? e : String(e));
}

function patchRelayPrototype(relay: object): void {
  const proto = Object.getPrototypeOf(relay) as RelayInternals & { [PATCHED]?: boolean };
  if (!proto || proto[PATCHED]) return;
  proto[PATCHED] = true;
  const connect = proto.connect;
  proto.connect = function (this: RelayInternals, opts?: unknown) {
    return connect.call(this, opts).catch((e: unknown) => { throw toError(e); });
  };
  const send = proto.send;
  proto.send = async function (this: RelayInternals, message: string) {
    const cp = this.connectionPromise;
    // No connection at all: keep the library's SendingOnClosedConnection throw.
    if (!cp) return send.call(this, message);
    cp.then(() => { this.ws?.send(message); }, () => { /* connect failed — handled by its caller */ });
  };
}

export class SimplePool extends BasePool {
  private relayPatched = false;

  override ensureRelay(...args: Parameters<BasePool['ensureRelay']>): ReturnType<BasePool['ensureRelay']> {
    // The base implementation creates + registers the relay synchronously
    // before its first await, so it is already in `this.relays` here — before
    // any send() on it can run.
    const p = super.ensureRelay(...args);
    if (!this.relayPatched) {
      for (const r of this.relays.values()) { patchRelayPrototype(r); this.relayPatched = true; break; }
    }
    return p;
  }
}
