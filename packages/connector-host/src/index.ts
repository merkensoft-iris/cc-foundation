/**
 * @cc/connector-host: the Connector Host of 05 §10 (P2-02). Loads connector packages,
 * runs them in bundled-Node child processes with the Node permission model (ADR 0009),
 * serves ScopedHttp with injected auth, enforces limits, keeps cursors, stores validated
 * records, runs ingest rules (drafts only) and tracks binding health with "Fix connector"
 * items. Storage crosses the ports in ports.ts; the core service wires them (D5).
 */
export { AuthUnavailableError, HostError } from './errors.js';
export {
  ConnectorHost,
  makeRedactor,
  nodeFetchTransport,
  refuseSymlinks,
  secretsOf,
  type ConnectorHostOptions,
  type Redactor,
  type InvokeOutcome,
  type LoadedConnector,
  type SyncOutcome,
} from './host.js';
export {
  NODE_RUNTIME_PIN,
  resolveNodeRuntime,
  runPermissionFlags,
  type NodeRuntimeOptions,
  type ResolvedNode,
} from './node-runtime.js';
export type {
  BindingHealth,
  BindingInfo,
  ConnectorDirectory,
  ConnectorHostPorts,
  CursorStore,
  FixItemSink,
  IdempotencyStore,
  IngestDraftItem,
  IngestEffect,
  IngestRule,
  IngestSink,
  RecordSchemaSource,
  RecordStore,
  RunEntry,
  RunLogLine,
  RunSink,
  SecretProvider,
  StoredInvocation,
  StoredRecord,
  AuthMaterial,
} from './ports.js';
export type { ChildToHost, HostToChild, InvokeSpec, RunInit } from './protocol.js';
export {
  createScopedHttp,
  DEFAULT_TIMEOUT_MS,
  type HttpTransport,
  type TransportRequest,
  type TransportResponse,
} from './scoped-http.js';

export const PACKAGE_NAME = '@cc/connector-host';
