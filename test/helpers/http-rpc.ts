import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RpcError } from '@muxledger/stellar';
import type { FakeRpc } from './fake-rpc.js';

/** A fake RPC that has an address, for whatever wants one. */
export async function serveRpc(rpc: FakeRpc): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body) as {
      id: number;
      method: string;
      params: object;
    };
    const answer = await rpc.client.call(method, params).then(
      (result) => ({ result }),
      (error: unknown) => ({
        error: {
          code: error instanceof RpcError ? error.code : -32_000,
          message: (error as Error).message,
        },
      }),
    );
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id, ...answer }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => void server.close(() => resolve())),
  };
}
