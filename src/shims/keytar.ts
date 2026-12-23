/**
 * Test-only in-memory keytar replacement. Aliased in vitest.config.ts so
 * NO test ever touches the real OS keychain: unmocked runs previously
 * leaked entries under the fake test service and later resolves picked
 * the leaked key over the freshly written key file (host-state test
 * failures that disappeared standalone and returned in the suite).
 * Mirrors the keytar surface the provider uses:
 * getPassword / setPassword / deletePassword (+ findCredentials kept
 * minimal for forward compatibility).
 */
const store = new Map<string, string>();

const key = (service: string, account: string) => `${service}\u0000${account}`;

export function getPassword(
  service: string,
  account: string,
): Promise<string | null> {
  return Promise.resolve(store.get(key(service, account)) ?? null);
}

export function setPassword(
  service: string,
  account: string,
  password: string,
): Promise<void> {
  store.set(key(service, account), password);
  return Promise.resolve();
}

export function deletePassword(
  service: string,
  account: string,
): Promise<boolean> {
  return Promise.resolve(store.delete(key(service, account)));
}

export function findCredentials(
  _service: string,
): Promise<{ account: string; password: string }[]> {
  return Promise.resolve([]);
}
