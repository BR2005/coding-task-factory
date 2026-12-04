import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runRepository } from './node-factory.ts';
import { repositoryRequest } from './repository.ts';
import { object } from './system.ts';

const port = Number(process.env.FACTORY_GUI_PORT || '4189');
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid FACTORY_GUI_PORT');
const host = '127.0.0.1:' + port;
const origin = 'http://' + host;
const token = randomBytes(32).toString('hex');
const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/app.css', 'app.css', 'text/css; charset=utf-8'],
  ['/app.js', 'app.js', 'application/javascript; charset=utf-8'],
].map(async ([route, file, mime]) => [route, { mime, content: await readFile(new URL('../gui/' + file, import.meta.url)) }] as const)));
type Job = { id: string; status: string; events: { stage: string; message: string; run?: string }[];
  result?: Record<string, unknown>; error?: string; run?: string };
const jobs = new Map<string, Job>();
let active = false;

const server = createServer({ requestTimeout: 12_000, maxHeaderSize: 8192 }, async (req, res) => {
  const respond = (status: number, value: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
    respond(403, { error: 'Use the local factory address shown in the terminal' });
    return;
  }
  const asset = assets.get(req.url ?? '');
  if (req.method === 'GET' && asset) {
    res.writeHead(200, { 'Content-Type': asset.mime });
    res.end(asset.content);
    return;
  }
  if (req.method === 'GET' && req.url === '/api/token') return respond(200, { token });
  const id = /^\/api\/jobs\/([a-f\d]{24})$/.exec(req.url ?? '')?.[1];
  if (id && req.method === 'GET' && req.headers['x-factory-token'] === token) {
    return jobs.has(id) ? respond(200, jobs.get(id)) : respond(404, { error: 'Run not found in this GUI session' });
  }
  if (req.method !== 'POST' || req.url !== '/api/jobs') return respond(404, { error: 'Route not found' });
  if (req.headers.origin !== origin || req.headers['x-factory-token'] !== token ||
      !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    return respond(403, { error: 'Invalid local request token, origin, or content type' });
  }
  if (active) return respond(409, { error: 'A repository job is already running' });
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 2048) {
        respond(413, { error: 'Request body exceeds 2 KiB' });
        return;
      }
    }
    const options = object(JSON.parse(body));
    if (typeof options.url !== 'string' || typeof options.ref !== 'string' ||
        (options.idea !== undefined && (typeof options.idea !== 'string' || options.idea.length > 500)) ||
        (options.mode !== 'inspect' && options.mode !== 'generate')) throw new Error('Invalid repository request');
    const target = repositoryRequest(options.url, options.ref);
    if (active) return respond(409, { error: 'A repository job is already running' });
    active = true;
    if (jobs.size >= 40) jobs.delete(jobs.keys().next().value!);
    const job: Job = { id: randomBytes(12).toString('hex'), status: 'running', events: [] };
    jobs.set(job.id, job);
    respond(202, { id: job.id });
    runRepository({ ...target, idea: options.idea, inspect: options.mode === 'inspect' }, undefined, event => {
      job.events.push(event);
      job.run = event.run;
    }).then(result => {
      job.status = String(result.manifest.status);
      const { baseCommit, profile, tasks } = result.manifest;
      job.result = { baseCommit, profile, tasks };
    }).catch(error => {
      job.status = 'failed';
      job.error = error instanceof Error ? error.message : String(error);
    }).finally(() => { active = false; });
  } catch (error) {
    respond(400, { error: error instanceof Error ? error.message : String(error) });
  }
});
server.headersTimeout = 8_000;
server.maxConnections = 16;
server.listen(port, '127.0.0.1', () => console.log('Coding Task Factory GUI: ' + origin));
