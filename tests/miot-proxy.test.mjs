import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import test from 'node:test';

const miotDistURL = new URL('../packages/miot/dist/', import.meta.url);

async function loadMiOTChunk(tag) {
  const indexSource = await readFile(new URL('index.js', miotDistURL), 'utf8');
  const chunkPath = indexSource.match(/import \{ Http[^;]+from '([^']+)'/)?.[1];
  assert.ok(chunkPath, 'MiOT bundle should import the chunk that exports Http');
  return import(`${new URL(chunkPath, miotDistURL).href}?proxy-test=${tag}`);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

/** 起一个记录请求的 HTTP 服务（既能当代理，也能当目标站） */
async function createServer(body) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await listen(server);
  const { port } = server.address();
  return {
    port,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function withEnv(patch, fn) {
  const backup = {};
  for (const key of Object.keys(patch)) {
    backup[key] = process.env[key];
    if (patch[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = patch[key];
    }
  }
  // loadMiOTChunk 在 import 时读取环境变量，这里必须等 fn 执行完再还原
  return fn().finally(() => {
    for (const key of Object.keys(patch)) {
      if (backup[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = backup[key];
      }
    }
  });
}

test('默认直连：设置了 HTTP_PROXY 也不会把小米请求送去代理', async () => {
  const proxy = await createServer({ proxied: true });
  const target = await createServer({ direct: true });

  try {
    const result = await withEnv(
      {
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        MIGPT_MI_PROXY: undefined,
      },
      async () => {
        const { Http } = await loadMiOTChunk(`direct-${Date.now()}`);
        return Http.get(`http://127.0.0.1:${target.port}/probe`, { timeout: 2000 });
      },
    );

    assert.deepEqual(result, { direct: true }, '应当直连目标站');
    assert.equal(proxy.requests.length, 0, '代理不应收到任何请求');
  } finally {
    await proxy.close();
    await target.close();
  }
});

test('显式设置 MIGPT_MI_PROXY=1 时走代理', async () => {
  const proxy = await createServer({ proxied: true });

  try {
    const result = await withEnv(
      {
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        MIGPT_MI_PROXY: '1',
      },
      async () => {
        const { Http } = await loadMiOTChunk(`proxied-${Date.now()}`);
        return Http.get('http://miot-proxy-test.invalid/probe', { timeout: 2000 });
      },
    );

    assert.deepEqual(result, { proxied: true });
    assert.deepEqual(proxy.requests, ['http://miot-proxy-test.invalid/probe']);
  } finally {
    await proxy.close();
  }
});
