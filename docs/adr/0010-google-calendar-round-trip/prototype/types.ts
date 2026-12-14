/**
 * Spike-local types for ADR 0010 (P0-07, S4), mirroring calendar@1 (02 §9.1) and the
 * host's HTTP surface (05 §6). They live here so the spike does not pre-empt P2-02
 * (@cc/connector-sdk) or P2-07 (the google-calendar connector in cc-connectors).
 */

export type UtcTimestamp = string;
export type IanaTimeZone = string;

export interface CalendarEventInput {
  calendarId: string;
  ccInstanceId: string;
  ccSeriesId: string;
  ccWorkspaceHash: string;
  ccRev: number;
  summary: string;
  description: string;
  start: { dateTime: string; timeZone: IanaTimeZone };
  end: { dateTime: string; timeZone: IanaTimeZone };
  busy: true;
  reminderMinutes: number[];
  colour?: string;
  ifMatch?: string;
}

export interface CalendarEvent {
  calendarId: string;
  eventId: string;
  etag: string;
  ccInstanceId?: string;
  ccWorkspaceHash?: string;
  ccSeriesId?: string;
  ccRev?: number;
  start: { dateTime: string; timeZone: IanaTimeZone };
  end: { dateTime: string; timeZone: IanaTimeZone };
  summary: string;
  deleted: boolean;
  updatedAt: UtcTimestamp;
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string | string[]>;
  json?: unknown;
  body?: string;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

export type ErrorCode =
  | 'E_INVARIANT'
  | 'E_PRECONDITION'
  | 'E_NOT_FOUND'
  | 'E_FORBIDDEN'
  | 'E_AUTH_EXPIRED'
  | 'E_RATE_LIMITED'
  | 'E_SYNC_TOKEN_EXPIRED'
  | 'E_UPSTREAM';

export class ProviderError extends Error {
  readonly code: ErrorCode;
  readonly status: number | undefined;

  constructor(code: ErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

export function jsonResponse(status: number, body: unknown): HttpResponse {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    json: () => Promise.resolve(text === '' ? undefined : JSON.parse(text)),
    text: () => Promise.resolve(text),
  };
}
