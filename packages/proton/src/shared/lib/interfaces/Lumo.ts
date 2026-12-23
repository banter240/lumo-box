/**
 * Node shim for @proton/shared/lib/interfaces/Lumo.
 *
 * Only the event response envelope is referenced (through the EventManager
 * type in redux/thunk.ts); upstream's interface just maps the typed event
 * lists of the WebClients API.
 */
export interface LumoEventResponse {
    More: boolean;
    Refresh: boolean;
    EventID: string;
    LumoSpaces?: unknown;
    LumoConversations?: unknown;
    LumoMessages?: unknown;
    LumoAssets?: unknown;
    LumoUserSettings?: unknown;
    LumoSkills?: unknown;
}
