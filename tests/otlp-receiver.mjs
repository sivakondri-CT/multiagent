import { once } from 'node:events';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';

// A local stand-in for the Langfuse OTLP endpoint that records exported spans.
export async function startReceiver() {
  const batches = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const document = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes);
    batches.push({ path: req.url, headers: req.headers, document });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port, batches,
    spans: () => batches.flatMap(({ document }) => document.resourceSpans)
      .flatMap(resource => resource.scopeSpans).flatMap(scope => scope.spans),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
