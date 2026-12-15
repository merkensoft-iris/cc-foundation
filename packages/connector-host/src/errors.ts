/**
 * Errors the Connector Host raises and reports. Codes travel to the caller (and, for a run
 * that failed, into the run record's detail); they are stable strings, not free text.
 */
export class HostError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'HostError';
    this.code = code;
  }
}

/** The SecretProvider raises this when a binding's credential is missing or unusable. */
export class AuthUnavailableError extends HostError {
  constructor(message: string) {
    super('E_AUTH', message);
    this.name = 'AuthUnavailableError';
  }
}
