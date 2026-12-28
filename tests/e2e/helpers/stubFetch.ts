import * as sinon from 'sinon';

export interface FetchCall {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
}

/**
 * Replaces the extension host's global `fetch`, which the bundle calls too, so
 * providers with a hard-coded endpoint can be tested offline. Restore the
 * returned stub in `afterEach`.
 */
export function stubFetch(respond: (call: FetchCall) => unknown): { calls: FetchCall[]; restore: () => void } {
    const calls: FetchCall[] = [];
    const stub = sinon.stub(globalThis, 'fetch').callsFake(async (input, init) => {
        const call: FetchCall = {
            url: String(input),
            method: init?.method ?? 'GET',
            headers: init?.headers as Record<string, string>,
            body: String(init?.body ?? ''),
        };
        calls.push(call);
        const reply = respond(call);
        return reply instanceof Response ? reply : new Response(JSON.stringify(reply), { status: 200 });
    });
    return { calls, restore: () => stub.restore() };
}
