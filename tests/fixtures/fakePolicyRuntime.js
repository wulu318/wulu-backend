'use strict';

const fs = require('node:fs');
const http = require('node:http');

const modePath = process.argv[2];
const requestedPort = Number(process.argv[3] || 0);
function readMode() {
  return fs.existsSync(modePath)
    ? fs.readFileSync(modePath, 'utf8').trim()
    : 'normal';
}

if (readMode() === 'fail-start') process.exit(3);

function responseBody(route, mode, request) {
  if (mode === 'bad-json') return 'not-json';
  if (route === '/api/plans/policy') {
    return JSON.stringify({
      code: 0,
      data: {
        mode: 'personal',
        revision: 77,
        source: 'rust-fixture',
        receivedUrl: request.url,
        headersForwarded: Boolean(request.headers.authorization || request.headers.cookie),
      },
    });
  }
  if (route === '/api/models/pricing-catalog') {
    return JSON.stringify({
      code: 0,
      data: { textModels: [], imageModels: [], videoModels: [] },
      catalogSource: 'fallback',
      degraded: false,
    });
  }
  if (route === '/api/plans') {
    return JSON.stringify({
      code: 0,
      data: [{
        id: 'plan-fixture',
        name: 'Fixture Plan',
        features: { fixture: true },
        modelAccess: ['model-fixture'],
      }],
    });
  }
  return null;
}

const server = http.createServer((request, response) => {
  const mode = readMode();
  const payload = responseBody(request.url, mode, request);
  if (payload === null) {
    response.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end('{"code":404}');
    return;
  }
  const send = () => {
    const contentType = mode === 'bad-json'
      ? 'text/plain; charset=utf-8'
      : 'application/json; charset=utf-8';
    response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    response.end(payload);
    if (mode === 'crash-after-response') {
      setTimeout(() => process.exit(4), 30);
    }
  };
  if (mode === 'slow-response') setTimeout(send, 250);
  else send();
});

server.listen(Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 0, '127.0.0.1', () => {
  process.stdout.write(`http://127.0.0.1:${server.address().port}\n`);
});

function stop() {
  server.close(() => process.exit(0));
}

process.once('SIGTERM', stop);
process.once('SIGINT', stop);
