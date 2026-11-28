/**
 * Shim for @proton/shared/lib/interfaces/Api (type-only usage in the
 * lumo-api-client mirror: core/client.ts, core/network.ts). Upstream calls
 * it with either a URL string or a full request descriptor object, and
 * with a response type parameter.
 */
export type Api = <T = any>(config: any) => Promise<T>;
