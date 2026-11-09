/**
 * BskBrowserFactory — `IBrowserFactory` for the bsk backend (spec 021).
 *
 * Batch A2 note: `src/bsk/**` is owned by batch A1 and may not exist yet. The
 * module is therefore loaded through a lazy, non-literal dynamic import so
 * this file (and `src/runtime.ts`) type-checks and loads before `src/bsk`
 * lands. `connect()` throws `BskUnavailableError` with an actionable message
 * when the module or its expected exports are missing.
 *
 * No `@ts-expect-error` is used: the import result is typed as `unknown` and
 * narrowed at runtime.
 */

import type { IPage } from './ipage.js';
import { CutePage, type BskSessionHandle } from './cute-page.js';
import type { IBrowserFactory } from '../runtime.js';
import type { BskSessionTransport } from '../bsk/transport.js';
import type { Method } from '../bsk/methods.js';
import { BskSiteActionContext } from '../bsk/site-action-context.js';

/** Specifier kept in a variable so TS does not try to resolve it at build time. */
const BSK_MODULE_SPECIFIER = '../bsk/index.js';

/** Minimal shape this factory needs from `src/bsk/index.ts`. */
export interface BskModuleLike {
  connectBskSession: (options?: {
    transport?: 'local' | 'remote';
    sessionId?: string;
    browserId?: string;
    url?: string;
    bskHome?: string;
    socketPath?: string;
    callTimeoutMs?: number;
  }) => Promise<BskSessionTransport>;
}

export class BskUnavailableError extends Error {
  constructor(detail: string) {
    super(
      `bsk backend is not available: ${detail}. ` +
      'Ensure src/bsk/index.ts exports connectBskSession, or use the opencli entry.',
    );
    this.name = 'BskUnavailableError';
  }
}

async function loadBsk(): Promise<BskModuleLike> {
  let mod: unknown;
  try {
    mod = await import(BSK_MODULE_SPECIFIER);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new BskUnavailableError(`could not load ${BSK_MODULE_SPECIFIER} (${message})`);
  }

  const candidate = mod as Partial<BskModuleLike> | null;
  if (typeof candidate?.connectBskSession !== 'function') {
    throw new BskUnavailableError(`${BSK_MODULE_SPECIFIER} does not export connectBskSession()`);
  }
  return candidate as BskModuleLike;
}

export class BskBrowserFactory implements IBrowserFactory {
  private _page: CutePage | null = null;
  private _transport: BskSessionTransport | null = null;
  /** 关闭阶段停止会话的真实失败；不影响连接清理，仅用于排查。 */
  get lastCloseError(): unknown {
    return this._lastCloseError;
  }
  private _lastCloseError: unknown = null;

  async connect(opts: {
    timeout?: number;
    session?: string;
    cdpEndpoint?: string;
    contextId?: string;
    preferredContextId?: string;
    idleTimeout?: number;
    windowMode?: 'foreground' | 'background';
    surface?: 'browser' | 'adapter';
    siteSession?: 'ephemeral' | 'persistent';
  } = {}): Promise<IPage> {
    if (this._page) return this._page;

    const bsk = await loadBsk();
    const transport = await bsk.connectBskSession({
      ...(opts.session?.trim() ? { sessionId: opts.session.trim() } : {}),
    });
    const actionContext = new BskSiteActionContext(transport, transport.sessionId);

    const handle: BskSessionHandle = {
      sessionId: transport.sessionId,
      transportKind: transport.kind,
      call: <T>(method: string, params: unknown, callOpts?: { timeoutMs?: number; signal?: AbortSignal }) =>
        actionContext.call<T>(method as Method, params, callOpts),
    };

    this._transport = transport;
    this._page = new CutePage(handle);
    return this._page;
  }

  async close(): Promise<void> {
    const transport = this._transport;
    this._page = null;
    this._transport = null;

    if (!transport) return;
    try {
      await transport.close();
    } catch (error) {
      this._lastCloseError = error;
    }
  }
}
