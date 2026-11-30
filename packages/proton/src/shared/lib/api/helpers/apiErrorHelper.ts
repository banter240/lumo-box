// Local shim of @proton/shared/lib/api/helpers/apiErrorHelper.
// Upstream (WebClients packages/shared) additionally exports isNotExistError,
// getIs401Error, getIsOfflineError, getIsUnreachableError with ttag and
// constants deps — trimmed to getApiError, the only export the vendored
// lumo-api-client consumes (core/generation-terminal.ts). Re-check upstream
// before extending; keep semantics identical (status/code/message/details).
export interface ApiErrorInfo {
    status?: number;
    code?: number;
    message?: string;
    details?: unknown;
}

export const getApiError = (e?: any): ApiErrorInfo => {
    if (!e) {
        return {};
    }
    const { data, status } = e;

    if (!data) {
        return {
            status,
        };
    }

    const { Error: errorMessage, Code: errorCode, Details: errorDetails } = data;

    if (!errorMessage) {
        return {
            status,
        };
    }

    return {
        status,
        code: errorCode,
        message: errorMessage,
        details: errorDetails,
    };
};
