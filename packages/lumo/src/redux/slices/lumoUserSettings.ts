/**
 * Node/CLI stub for the Lumo user-settings slice.
 *
 * The browser slice loads settings from localStorage and the remote API; the
 * box keeps its Lumo preferences outside Redux, so the slice only carries the
 * shape the vendored sagas write to (drive folder index bookkeeping, memories
 * reset, chat history sort preference).
 */

import { createAction, createReducer } from '@reduxjs/toolkit';

export type ChatHistoryDateField = 'updatedAt' | 'createdAt';

export type IndexedDriveFolder = {
    id: string;
    nodeUid: string;
    name: string;
    path: string;
    spaceId?: string;
    indexedAt: number;
    documentCount: number;
    isActive: boolean;
};

export type LumoUserSettings = {
    indexedDriveFolders?: IndexedDriveFolder[];
    chatHistoryDateField?: ChatHistoryDateField;
    memories?: unknown[];
    memoryPromptsSinceAutoSave?: number;
    memoryLastProcessedMessageAt?: string;
};

export const updateLumoUserSettings = createAction<Partial<LumoUserSettings>>('lumo/userSettings/update');
export const updateLumoUserSettingsWithAutoSave = createAction<Partial<LumoUserSettings>>(
    'lumo/userSettings/updateWithAutoSave'
);

const initialState: LumoUserSettings = {
    indexedDriveFolders: [],
};

const lumoUserSettingsReducer = createReducer(initialState, (builder) => {
    builder
        .addCase(updateLumoUserSettings, (state, action) => ({ ...state, ...action.payload }))
        .addCase(updateLumoUserSettingsWithAutoSave, (state, action) => ({ ...state, ...action.payload }));
});

export default lumoUserSettingsReducer;
