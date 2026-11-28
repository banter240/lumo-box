/**
 * Shim for @proton/shared/lib/api/helpers/apiErrorHelper — only getApiError,
 * which the lumo-api-client mirror needs (core/generation-terminal.ts).
 * Copied from WebClients packages/shared/lib/api/helpers/apiErrorHelper.ts
 * minus the ttag-dependent exports.
 */
export const getApiError = (e?: any) => {
  if (!e) {
    return {};
  }
  const { data, status } = e;

  if (!data) {
    return { status };
  }

  const { Error: errorMessage, Code: errorCode, Details: errorDetails } = data;

  if (!errorMessage) {
    return { status };
  }

  return {
    status,
    code: errorCode,
    message: errorMessage,
    details: errorDetails,
  };
};
