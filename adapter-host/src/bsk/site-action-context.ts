/**
 * Automatic cooperation context for OpenCLI site adapters.
 *
 * OpenCLI adapters were written against a page object and do not carry BSK's
 * action receipts. The native BSK command layer handles those receipts itself;
 * this wrapper provides the same safety envelope at the shared CutePage seam.
 */

import type { BskCallOptions } from './client.js';
import { BskRpcError } from './errors.js';
import { requiresInterruptGate } from './effects.js';
import { METHODS, type Method } from './methods.js';
import type { ControlPolicy, CooperateResult } from './protocol.js';

interface BskCallerLike {
  call<T = unknown>(method: Method, params?: unknown, options?: BskCallOptions): Promise<T>;
}

const CONTEXT_INVALIDATING_METHODS = new Set<Method>([
  METHODS.toolNavigate,
  METHODS.toolNavigateBack,
  METHODS.toolNavigateForward,
  METHODS.toolReload,
  METHODS.toolTabCreate,
  METHODS.toolTabClose,
  METHODS.toolTabBorrow,
  METHODS.toolTabReturn,
  METHODS.toolTabSelect,
]);

// The extension explicitly allows these on a newly-created about:blank tab.
// Sending the first navigation without a receipt avoids trying to observe a
// document that has no readable frame yet.
const BOOTSTRAP_METHODS = new Set<Method>([
  METHODS.toolNavigate,
  METHODS.toolEmulate,
  METHODS.toolWindowResize,
  METHODS.toolTabClose,
]);

const RETRYABLE_CONTEXT_REASONS = new Set([
  'cooperation_sync_required',
  'control_context_invalid',
  'observation_required',
  'observation_changed',
  'document_changed',
  'human_intervention',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function retryableContextFailure(error: unknown): boolean {
  if (!(error instanceof BskRpcError)) {
    return /requires (?:a valid )?context returned by (?:the )?latest cooperate sync/i.test(
      error instanceof Error ? error.message : String(error),
    );
  }
  const data = isRecord(error.data) ? error.data : undefined;
  if (data?.effect_state !== undefined && data.effect_state !== 'none') return false;
  return (
    (typeof data?.reason === 'string' && RETRYABLE_CONTEXT_REASONS.has(data.reason))
    || /requires (?:a valid )?context returned by (?:the )?latest cooperate sync/i.test(error.message)
  );
}

export class BskSiteActionContext {
  private contextId: string | undefined;
  private observationId: string | undefined;
  private controlPolicy: ControlPolicy | null | undefined;
  private syncInFlight: Promise<void> | undefined;

  constructor(
    private readonly client: BskCallerLike,
    private readonly sessionId: string,
  ) {}

  private async sync(tabId?: number): Promise<void> {
    this.syncInFlight ??= (async () => {
      const result = await this.client.call<CooperateResult>(METHODS.toolCooperate, {
        session_id: this.sessionId,
        action: 'sync',
        // OpenCLI adapters do not provide the semantic observation receipt
        // required by target policy. Strict keeps their existing selector/script
        // semantics while still enforcing session ownership and action context.
        control_policy: 'strict',
        ...(tabId === undefined ? {} : { tab_id: tabId }),
      }, { timeoutMs: 35_000 });
      if (typeof result.context_id !== 'string' || result.context_id === '') {
        throw new Error('cooperate sync returned no context_id');
      }
      this.contextId = result.context_id;
      this.controlPolicy = result.control_policy;
      const observation = isRecord(result.observation) ? result.observation : undefined;
      const observationId = result.observation_id
        ?? (typeof observation?.observation_id === 'string' ? observation.observation_id : undefined);
      this.observationId = observationId;
    })().finally(() => {
      this.syncInFlight = undefined;
    });
    return this.syncInFlight;
  }

  private async ensureContext(tabId?: number): Promise<void> {
    if (this.contextId === undefined) await this.sync(tabId);
  }

  private decorate(params: unknown): unknown {
    if (!isRecord(params)) return params;
    return {
      ...params,
      ...(params.context_id === undefined && this.contextId !== undefined
        ? { context_id: this.contextId }
        : {}),
      ...(params.observation_id === undefined && this.observationId !== undefined
        ? { observation_id: this.observationId }
        : {}),
    };
  }

  async call<T = unknown>(
    method: Method,
    params?: unknown,
    options?: BskCallOptions,
  ): Promise<T> {
    if (!requiresInterruptGate(method)) {
      return this.client.call<T>(method, params, options);
    }

    const tabId = isRecord(params) && typeof params.tab_id === 'number'
      ? params.tab_id
      : undefined;
    const bootstrapCandidate = this.contextId === undefined && BOOTSTRAP_METHODS.has(method);
    if (!bootstrapCandidate) await this.ensureContext(tabId);

    try {
      return await this.client.call<T>(method, this.decorate(params), options);
    } catch (error) {
      if (!retryableContextFailure(error)) throw error;
      this.contextId = undefined;
      this.observationId = undefined;
      await this.sync(tabId);
      return this.client.call<T>(method, this.decorate(params), options);
    } finally {
      // Target/strict observations authorize one untargeted action and are
      // consumed by the extension. The next OpenCLI adapter call needs a new
      // receipt rather than a recycled observation id.
      if (
        this.controlPolicy === 'target'
        || this.controlPolicy === 'strict'
        || CONTEXT_INVALIDATING_METHODS.has(method)
      ) {
        this.contextId = undefined;
        this.observationId = undefined;
      }
    }
  }
}
