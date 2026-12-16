/**
 * The connector run child: the only code that executes inside the bundled Node process with
 * `--permission` (ADR 0009). It reads one `init` line on stdin, imports the connector module
 * from the allowlisted package directory, serves the ConnectorContext over the stdio
 * JSON-line protocol, and reports exactly one terminal message: `done`, `needs_user` or
 * `error`. stdout carries protocol lines only; diagnostics go to stderr.
 *
 * The host spawns this file with the Node permission model in force: fs scoped to the
 * package and a per-run temp directory, child processes and workers denied. It has no Node
 * fs, network or process access of its own beyond stdio — ctx.http and ctx.state cross the
 * protocol to the host, which enforces the host allowlist and the credential injection.
 */
import type {
  ConnectorContext,
  ConnectorModule,
  ConnectorRecord,
  HttpRequest,
  HttpResponse,
  NeedsUserReason,
} from '@cc/connector-sdk';

import type { ChildToHost, HostToChild, RunInit } from './protocol.js';

let nextId = 1;
const pending = new Map<number, (message: HostToChild) => void>();

function send(message: ChildToHost): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * Exits once every line written so far has left the process. Pipe writes are asynchronous
 * on macOS and Windows, so a bare process.exit() right after send() can drop the terminal
 * line the host is waiting for.
 */
function exitAfterFlush(code: number): void {
  process.stdout.write('', () => process.exit(code));
}

/** Thrown by ctx.needsUser after it has reported, so the handler stops where it is. */
class NeedsUserStop extends Error {
  constructor() {
    super('the run handed the binding to the user');
    this.name = 'NeedsUserStop';
  }
}

let terminalSent = false;

/** Sends the run's one terminal message; later ones (a connector that caught needsUser) are dropped. */
function finish(message: ChildToHost): void {
  if (terminalSent) return;
  terminalSent = true;
  send(message);
  exitAfterFlush(0);
}

/** The request messages: they carry no `id`; `ask` adds one and awaits the matching answer. */
type ChildRequest =
  | { readonly type: 'http'; readonly req: HttpRequest }
  | { readonly type: 'state.get'; readonly key: string }
  | { readonly type: 'state.set'; readonly key: string; readonly value: string }
  | { readonly type: 'emit'; readonly record: ConnectorRecord };

/** One request/response round trip with the host. */
function ask<T extends HostToChild>(message: ChildRequest): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, (response) => {
      if (response.type === messageTypeOf(message) && (response as { id: number }).id === id) {
        resolve(response as T);
      } else {
        reject(
          new Error(`protocol mismatch: expected ${messageTypeOf(message)}, got ${response.type}`),
        );
      }
    });
    send({ ...message, id } as ChildToHost);
  });
}

function messageTypeOf(message: ChildRequest): HostToChild['type'] {
  switch (message.type) {
    case 'http':
      return 'http.response';
    case 'state.get':
    case 'state.set':
      return 'state.value';
    case 'emit':
      return 'ack';
  }
}

class ProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

interface Refusal {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

function fail(message: Refusal, what: string): never {
  if (!message.ok) {
    throw new ProtocolError(
      message.code ?? 'E_PROTOCOL',
      `${what}: ${message.message ?? 'the host refused'}`,
    );
  }
  return undefined as never;
}

function buildContext(init: RunInit): { ctx: ConnectorContext; flush: () => Promise<void> } {
  const abort = new AbortController();
  const fixedClock = init.clock.kind === 'fixed' ? init.clock.iso : undefined;
  // emit() is void for the connector; the host still validates every record before the run
  // finishes (C-05-05), so emits queue on one chain the run awaits before reporting done.
  let emitChain: Promise<void> = Promise.resolve();
  const ctx: ConnectorContext = {
    run: init.run,
    settings: init.settings,
    http: {
      async request(req: HttpRequest): Promise<HttpResponse> {
        const response = await ask<Extract<HostToChild, { type: 'http.response' }>>({
          type: 'http',
          req,
        });
        fail(response, 'http request refused');
        const body = response.body ?? '';
        return {
          status: response.status ?? 0,
          headers: response.headers ?? {},
          async json(): Promise<unknown> {
            return JSON.parse(body) as unknown;
          },
          async text(): Promise<string> {
            return body;
          },
        };
      },
    },
    state: {
      async get(key: string): Promise<string | null> {
        const response = await ask<Extract<HostToChild, { type: 'state.value' }>>({
          type: 'state.get',
          key,
        });
        fail(response, 'state.get refused');
        return response.value ?? null;
      },
      async set(key: string, value: string): Promise<void> {
        const response = await ask<Extract<HostToChild, { type: 'state.value' }>>({
          type: 'state.set',
          key,
          value,
        });
        fail(response, 'state.set refused');
      },
    },
    emit(record: ConnectorRecord): void {
      emitChain = emitChain.then(async () => {
        const response = await ask<Extract<HostToChild, { type: 'ack' }>>({ type: 'emit', record });
        fail(response, 'record refused');
      });
    },
    log(level, msg, fields) {
      send({ type: 'log', level, msg, ...(fields === undefined ? {} : { fields }) });
    },
    needsUser(reason: NeedsUserReason, detail: string): never {
      finish({ type: 'needs_user', reason, detail });
      throw new NeedsUserStop();
    },
    signal: abort.signal,
    clock: { now: () => fixedClock ?? new Date().toISOString() },
  };
  return {
    ctx,
    /** Awaits every queued emit, surfacing a refused record as the run's error. */
    flush: async () => {
      await emitChain;
    },
  };
}

async function run(init: RunInit): Promise<unknown> {
  const module = (await import(init.entry)) as ConnectorModule;
  const { ctx, flush } = buildContext(init);
  let output: unknown;
  switch (init.invoke.kind) {
    case 'action': {
      const handler = module.actions[init.invoke.name];
      if (handler === undefined) {
        throw new ProtocolError('E_NOT_FOUND', `connector has no action ${init.invoke.name}`);
      }
      output = await handler(ctx, init.invoke.input);
      break;
    }
    case 'sync': {
      const handler = module.syncs?.[init.invoke.name];
      if (handler === undefined) {
        throw new ProtocolError('E_NOT_FOUND', `connector has no sync ${init.invoke.name}`);
      }
      output = await handler(ctx, init.invoke.cursor);
      break;
    }
    case 'health':
      output = await module.healthCheck(ctx);
      break;
  }
  await flush();
  return output;
}

/** Splits the stdin stream into JSON lines and drives the run as soon as init arrives. */
async function main(): Promise<void> {
  let buffer = '';
  let started = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      const message = JSON.parse(line) as HostToChild;
      if (message.type === 'init') {
        if (started) {
          throw new ProtocolError('E_PROTOCOL', 'the host sent init twice');
        }
        started = true;
        // The run starts now; the host holds stdin open for abort, so nothing waits for end.
        run(message.init)
          .then((output) => {
            finish({ type: 'done', output });
          })
          .catch((error: unknown) => {
            finish({
              type: 'error',
              code: error instanceof ProtocolError ? error.code : 'E_INVOCATION',
              message: error instanceof Error ? error.message : String(error),
            });
          });
      } else if (message.type === 'abort') {
        exitAfterFlush(0);
      } else {
        pending.get(message.id)?.(message);
      }
    }
  });

  await new Promise<void>((resolve) => process.stdin.on('end', resolve));
  if (!started) {
    throw new ProtocolError('E_PROTOCOL', 'the host closed stdin without an init message');
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `run-child: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
