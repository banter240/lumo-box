// Local shim of @proton/shared/lib/interfaces/Api — upstream is 5 lines;
// consumed by lumo-api-client core/client.ts + core/network.ts for the Api type.
export type Api = <T = any>(arg: object) => Promise<T>;

export interface ApiResponse {
    Code: number;
}
