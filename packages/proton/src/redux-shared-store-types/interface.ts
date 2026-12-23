/**
 * Node shim for @proton/redux-shared-store-types/interface.
 *
 * Upstream's ProtonThunkArguments is the shared-store extra-argument bag
 * (api, event manager, authentication, …). The box's thunk arguments extend
 * it with dbApi/lumoApi only, so the base carries an open index signature.
 */
export interface ProtonThunkArguments {
    [key: string]: unknown;
}
