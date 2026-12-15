/**
 * @cc/connector-sdk: the connector runtime API and manifest of 05 §5-6 (P2-02).
 *
 * Connector packages import only this package (D2); it is self-contained and pure, so the
 * same types compile into the bundled-Node run child and into `pnpm cc:test-connector`
 * fixture tests. The host that serves the API lives in @cc/connector-host.
 */
export * from './context.js';
export * from './manifest.js';

export const PACKAGE_NAME = '@cc/connector-sdk';
