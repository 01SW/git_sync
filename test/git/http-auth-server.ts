/**
 * Minimal smart-HTTP git server with HTTP Basic authentication, used by the
 * HTTPS credential tests.
 *
 * It mimics the behaviour of GitHub/GitLab closely enough for git's
 * credential flow:
 *   - unauthenticated requests get `401` + `WWW-Authenticate: Basic realm="git"`
 *   - valid `Authorization: Basic base64(user:pass)` requests are proxied to
 *     `git http-backend` (CGI), so real fetch/push over HTTP works
 *   - wrong credentials keep getting `401`
 *
 * Everything is local (`127.0.0.1`, random port); no network access needed.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface HttpGitServerOptions {
  /** Directory that contains the bare repositories (GIT_PROJECT_ROOT). */
  rootDir: string;
  username: string;
  password: string;
  realm?: string;
}

export interface HttpGitServer {
  /** Base url, e.g. `http://127.0.0.1:41234`. */
  baseUrl: string;
  /** Url of one bare repository below `rootDir`. */
  repoUrl(repoName: string): string;
  /** Number of HTTP requests handled so far (any status). */
  requestCount: number;
  /** Number of requests rejected with 401. */
  unauthorizedCount: number;
  /** Stop listening and kill any in-flight backend processes. */
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 32 * 1024 * 1024;

function expectedBasicHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

/** Read the whole request body (bounded). */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

interface CgiResponse {
  status: number;
  headers: { name: string; value: string }[];
  body: Buffer;
}

/** Split raw CGI output into status/headers/body. */
function parseCgiOutput(raw: Buffer): CgiResponse {
  // CGI headers are separated from the body by an empty line.
  let headerEnd = raw.indexOf('\r\n\r\n');
  let separatorLength = 4;
  if (headerEnd === -1) {
    headerEnd = raw.indexOf('\n\n');
    separatorLength = 2;
  }
  if (headerEnd === -1) {
    return { status: 200, headers: [], body: raw };
  }
  const headerText = raw.subarray(0, headerEnd).toString('utf8');
  const body = raw.subarray(headerEnd + separatorLength);
  let status = 200;
  const headers: { name: string; value: string }[] = [];
  for (const line of headerText.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === 'status') {
      const code = Number.parseInt(value, 10);
      if (Number.isFinite(code)) status = code;
      continue;
    }
    headers.push({ name, value });
  }
  return { status, headers, body };
}

/** Run `git http-backend` for one request and return its CGI output. */
function runBackend(
  rootDir: string,
  req: IncomingMessage,
  pathInfo: string,
  query: string,
  body: Buffer,
): Promise<CgiResponse> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_PROJECT_ROOT: rootDir,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: pathInfo,
      QUERY_STRING: query,
      REQUEST_METHOD: req.method ?? 'GET',
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      CONTENT_LENGTH: String(body.length),
      REMOTE_ADDR: req.socket.remoteAddress ?? '127.0.0.1',
      SERVER_PROTOCOL: 'HTTP/1.1',
      SERVER_NAME: '127.0.0.1',
      SERVER_PORT: String((req.socket.localPort ?? 0)),
      REMOTE_USER: 'git-sync-test',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    };
    // Forward the protocol version header (git's CGI mapping: Git-Protocol ->
    // HTTP_GIT_PROTOCOL) so protocol v2 works exactly like on real servers.
    const gitProtocol = req.headers['git-protocol'];
    if (typeof gitProtocol === 'string' && gitProtocol.length > 0) {
      env.HTTP_GIT_PROTOCOL = gitProtocol;
    }

    const child = spawn('git', ['http-backend'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin.on('error', () => {
      // The backend may exit before consuming the whole body; ignore EPIPE.
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && chunks.length === 0) {
        reject(new Error(`git http-backend 退出码 ${code}：${stderr.trim()}`));
        return;
      }
      resolve(parseCgiOutput(Buffer.concat(chunks)));
    });
    child.stdin.end(body);
  });
}

/**
 * Start the authenticated git HTTP server. The caller owns the bare
 * repositories below `rootDir` (and must set `http.receivepack true` there for
 * pushes to be allowed).
 */
export async function startHttpGitServer(options: HttpGitServerOptions): Promise<HttpGitServer> {
  const realm = options.realm ?? 'git';
  const expected = expectedBasicHeader(options.username, options.password);
  let requestCount = 0;
  let unauthorizedCount = 0;

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    requestCount += 1;
    try {
      const authorization = req.headers.authorization ?? '';
      if (authorization !== expected) {
        unauthorizedCount += 1;
        // Drain the body so keep-alive connections stay usable.
        await readBody(req).catch(() => undefined);
        res.writeHead(401, {
          'WWW-Authenticate': `Basic realm="${realm}"`,
          'Content-Type': 'text/plain; charset=utf-8',
        });
        res.end('Unauthorized');
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = (req.method ?? 'GET').toUpperCase();
      const isInfoRefs = method === 'GET' && url.pathname.endsWith('/info/refs');
      const isUploadPack = method === 'POST' && url.pathname.endsWith('/git-upload-pack');
      const isReceivePack = method === 'POST' && url.pathname.endsWith('/git-receive-pack');
      if (!isInfoRefs && !isUploadPack && !isReceivePack) {
        await readBody(req).catch(() => undefined);
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const body = method === 'POST' ? await readBody(req) : Buffer.alloc(0);
      const cgi = await runBackend(options.rootDir, req, url.pathname, url.search.replace(/^\?/, ''), body);

      for (const header of cgi.headers) {
        // Content-Length is set from the actual body below; skip a stale one.
        if (header.name.toLowerCase() === 'content-length') continue;
        res.setHeader(header.name, header.value);
      }
      res.statusCode = cgi.status;
      res.setHeader('Content-Length', cgi.body.length);
      res.end(cgi.body);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(`git http-backend 代理失败：${(error as Error).message}`);
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    repoUrl(repoName: string): string {
      const clean = repoName.replace(/^\/+/, '');
      return `${baseUrl}/${clean}`;
    },
    get requestCount(): number {
      return requestCount;
    },
    get unauthorizedCount(): number {
      return unauthorizedCount;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
