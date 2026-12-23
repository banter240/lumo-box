import { describe, it, expect, vi, afterEach } from 'vitest';
import { createProtonApi } from '../../src/auth/api-factory.js';
import type { ProtonApiError } from '../../src/lumo-client/types.js';

describe('createProtonApi error handling', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('preserves parsed and raw Proton error body on non-2xx JSON responses', async () => {
        const bodyText = JSON.stringify({ Code: 5003, Error: 'App version outdated' });
        vi.stubGlobal('fetch', vi.fn(async () =>
            new Response(bodyText, { status: 400, statusText: 'Bad Request' })));

        const api = createProtonApi({ uid: 'u', accessToken: 't' });

        await expect(
            api({ url: 'ai/v1/chat/completions', method: 'post', data: {} })
        ).rejects.toMatchObject({
            message: 'App version outdated',
            status: 400,
            Code: 5003,
            data: { Code: 5003, Error: 'App version outdated' },
            body: bodyText,
        });
    });

    it('uses OpenAI-shaped error.message as the thrown Error message', async () => {
        const bodyText = JSON.stringify({
            error: {
                message: 'This model\'s maximum context length is 131072 tokens.',
                type: 'invalid_request_error',
                code: 'context_length_exceeded',
            },
        });
        vi.stubGlobal('fetch', vi.fn(async () =>
            new Response(bodyText, { status: 400, statusText: 'Bad Request' })));

        const api = createProtonApi({ uid: 'u', accessToken: 't' });

        await expect(
            api({ url: 'ai/v1/chat/completions', method: 'post', data: { model: 'lumo-max', messages: [] } })
        ).rejects.toMatchObject({
            message: 'This model\'s maximum context length is 131072 tokens.',
            status: 400,
            body: bodyText,
        });
    });

    it('falls back to status text and keeps the raw body when not JSON', async () => {
        vi.stubGlobal('fetch', vi.fn(async () =>
            new Response('gateway boom', { status: 502, statusText: 'Bad Gateway' })));

        const api = createProtonApi({ uid: 'u', accessToken: 't' });

        let err: ProtonApiError | undefined;
        try {
            await api({ url: 'ai/v1/limits', method: 'get' });
        } catch (e) {
            err = e as ProtonApiError;
        }

        expect(err?.status).toBe(502);
        expect(err?.body).toBe('gateway boom');
        expect(err?.data).toBeUndefined();
        expect(err?.message).toContain('502');
    });
});

describe('createProtonApi 401 retry', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('hands the rejected credentials to onAuthError and retries with the returned pair', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(new Response('', { status: 401, statusText: 'Unauthorized' }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const onAuthError = vi.fn(async () => ({ uid: 'u', accessToken: 'fresh' }));
        const api = createProtonApi({ uid: 'u', accessToken: 'stale', onAuthError });

        await expect(api({ url: 'ai/v1/limits', method: 'get' })).resolves.toEqual({ ok: true });
        expect(onAuthError).toHaveBeenCalledWith({ uid: 'u', accessToken: 'stale' });
        const secondInit = fetchMock.mock.calls[1][1] as RequestInit;
        expect((secondInit.headers as Record<string, string>)['Authorization']).toBe('Bearer fresh');
    });

    it('leaves the 401 to surface when onAuthError returns null', async () => {
        const fetchMock = vi.fn(async () =>
            new Response(JSON.stringify({ Code: 10013, Error: 'Invalid refresh token' }), {
                status: 401,
                statusText: 'Unauthorized',
            }));
        vi.stubGlobal('fetch', fetchMock);
        const api = createProtonApi({
            uid: 'u',
            accessToken: 'stale',
            onAuthError: async () => null,
        });

        await expect(api({ url: 'ai/v1/limits', method: 'get' })).rejects.toMatchObject({
            status: 401,
            Code: 10013,
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
