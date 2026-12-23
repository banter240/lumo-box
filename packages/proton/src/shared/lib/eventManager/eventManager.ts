/**
 * Node shim for @proton/shared/lib/eventManager/eventManager.
 *
 * The vendored lumo sources only carry the class type (through
 * `LumoThunkArguments.lumoEventManager`); no event polling runs in the box.
 */
export type EventManager<T> = {
    call: () => Promise<{ result: T }>;
    stop: () => void;
    reset: () => void;
};
