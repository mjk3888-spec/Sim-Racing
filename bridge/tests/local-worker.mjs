/* Serves the REAL worker/index.js on localhost over HTTP, with an in-memory
   Durable Object, so the bridge can be tested end to end without Cloudflare.
   node --import ./bridge/tests/register.mjs bridge/tests/local-worker.mjs [port] */
import http from 'node:http';
import { worker, makeEnv, joinSocket } from './fake-do.mjs';

export function startLocalWorker(port = 0) {
  const env = makeEnv();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request('http://127.0.0.1' + req.url, {
      method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : body
    });
    const r = await worker.fetch(request, env);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ server, env, port: server.address().port, joinSocket })));
}

if (process.argv[1] && process.argv[1].endsWith('local-worker.mjs')) {
  const { port } = await startLocalWorker(Number(process.argv[2] || 8787));
  console.log('local worker on http://127.0.0.1:' + port);
}
