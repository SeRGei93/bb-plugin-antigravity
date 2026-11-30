// Локальный HTTP-мост (127.0.0.1:<port>) для CLOUD_CODE_URL -> BB Server Relay (/api/v1/plugins/antigravity/http/relay).

export const RELAY_BRIDGE_MJS = `// Локальный loopback-мост CLOUD_CODE_URL -> защищённый HTTP Relay на BB-сервере.
import { createServer } from 'node:http';

const SKIP_REQ_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding']);
const SKIP_RES_HEADERS = new Set(['connection', 'keep-alive', 'content-encoding', 'content-length', 'transfer-encoding']);
const RELOAD_RETRY_DELAYS_MS = [250, 400, 700, 1200];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRelayWithReloadRetry(relayUrl, init, log) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RELOAD_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const res = await fetch(relayUrl, init);
      // Во время горячего обновления плагина на BB-сервере роут /relay на ~100-300 мс отвечает 503 ("plugin is not running").
      if ((res.status === 502 || res.status === 503) && attempt < RELOAD_RETRY_DELAYS_MS.length) {
        const cloneText = await res.clone().text().catch(() => '');
        if (/plugin.*not running|reloading|unavailable|bad gateway/i.test(cloneText) || res.status === 503) {
          log?.(\`серверный /relay перезагружается (HTTP \${res.status}), повтор #\${attempt + 1}\`);
          await sleep(RELOAD_RETRY_DELAYS_MS[attempt]);
          continue;
        }
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < RELOAD_RETRY_DELAYS_MS.length) {
        await sleep(RELOAD_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw err;
    }
  }
  throw lastErr ?? new Error('relay fetch failed');
}

export function startLocalCloudCodeRelay({ relayUrl, hubToken, getSessionKey, log }) {
  if (!relayUrl || !hubToken) return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);

        const headers = {
          'x-agy-hub-token': hubToken,
          'x-agy-target-path': req.url || '/',
          'x-agy-target-method': req.method || 'POST',
        };
        const sid = getSessionKey?.();
        if (sid) headers['x-agy-session-key'] = sid;

        for (const [key, val] of Object.entries(req.headers)) {
          if (SKIP_REQ_HEADERS.has(key.toLowerCase())) continue;
          if (typeof val === 'string') headers[key] = val;
        }

        const upstream = await fetchRelayWithReloadRetry(
          relayUrl,
          {
            method: 'POST',
            headers,
            body: body.length > 0 ? body : undefined,
          },
          log,
        );

        const outHeaders = {};
        upstream.headers.forEach((v, k) => {
          if (!SKIP_RES_HEADERS.has(k.toLowerCase())) outHeaders[k] = v;
        });

        res.writeHead(upstream.status, outHeaders);
        if (upstream.body) {
          for await (const chunk of upstream.body) {
            res.write(Buffer.from(chunk));
          }
        }
        res.end();
      } catch (err) {
        log?.(\`ошибка локального relay CLOUD_CODE_URL: \${err?.message ?? err}\`);
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 502, message: String(err?.message ?? err) } }));
        } else {
          res.end();
        }
      }
    });

    server.once('error', (err) => reject(err));
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const url = \`http://127.0.0.1:\${port}\`;
      log?.(\`локальный CLOUD_CODE_URL relay поднят на \${url} -> \${relayUrl}\`);
      resolve({
        url,
        close: () => {
          try { server.close(); } catch {}
        },
      });
    });
  });
}
`;
