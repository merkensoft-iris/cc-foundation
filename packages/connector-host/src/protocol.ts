/**
 * The stdio JSON-line channel between the Connector Host and a run child (ADR 0009: it
 * replaces the utilityProcess MessagePort the design first assumed). One JSON value per
 * line; requests carry an `id` answered by the matching response. The run child
 * (run-child.ts) speaks this protocol; the types are compile-time only for both sides.
 */
import type { ConnectorRecord, HttpRequest, NeedsUserReason } from '@cc/connector-sdk';

export type InvokeSpec =
  | { readonly kind: 'action'; readonly name: string; readonly input: unknown }
  | { readonly kind: 'sync'; readonly name: string; readonly cursor: string | null }
  | { readonly kind: 'health' };

/** What the host tells the run child to start one run. */
export interface RunInit {
  /** Absolute file URL of the connector module to import (inside the allowlisted package). */
  readonly entry: string;
  readonly run: {
    readonly id: string;
    readonly connectorId: string;
    readonly version: string;
    readonly bindingId: string;
    readonly action?: string;
    readonly sync?: string;
    readonly idempotencyKey?: string;
    readonly deadline: string;
  };
  /** Injectable clock for deterministic tests (05 §13 item 4). */
  readonly clock: { readonly kind: 'system' } | { readonly kind: 'fixed'; readonly iso: string };
  readonly settings: Record<string, unknown>;
  readonly invoke: InvokeSpec;
}

export type HostToChild =
  | { readonly type: 'init'; readonly init: RunInit }
  | { readonly type: 'abort' }
  | {
      readonly type: 'http.response';
      readonly id: number;
      readonly ok: boolean;
      readonly status?: number;
      readonly headers?: Record<string, string>;
      readonly body?: string;
      readonly code?: string;
      readonly message?: string;
    }
  | {
      readonly type: 'state.value';
      readonly id: number;
      readonly ok: boolean;
      readonly value?: string | null;
      readonly code?: string;
      readonly message?: string;
    }
  | {
      readonly type: 'ack';
      readonly id: number;
      readonly ok: boolean;
      readonly code?: string;
      readonly message?: string;
    };

export type ChildToHost =
  | { readonly type: 'ready' }
  | { readonly type: 'http'; readonly id: number; readonly req: HttpRequest }
  | { readonly type: 'state.get'; readonly id: number; readonly key: string }
  | {
      readonly type: 'state.set';
      readonly id: number;
      readonly key: string;
      readonly value: string;
    }
  | { readonly type: 'emit'; readonly id: number; readonly record: ConnectorRecord }
  | {
      readonly type: 'log';
      readonly level: 'debug' | 'info' | 'warn' | 'error';
      readonly msg: string;
      readonly fields?: Record<string, string | number | boolean>;
    }
  | { readonly type: 'needs_user'; readonly reason: NeedsUserReason; readonly detail: string }
  | { readonly type: 'done'; readonly output: unknown }
  | { readonly type: 'error'; readonly code?: string; readonly message: string };
