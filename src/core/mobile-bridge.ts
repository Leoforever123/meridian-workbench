import { createServer, type IncomingMessage } from 'node:http';
import { hostname, networkInterfaces } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { BridgeCrypto, digest, same } from './bridge-crypto.js';
import { bridgePath as base } from '../shared/bridge-wire.js';
import { isBridgeAddress } from '../shared/mobile.js';
import { z } from 'zod';
import type { MeridianDatabase } from './database.js';
import { MobileSync } from './mobile-sync.js';
import { downloadAndExtractPaperPdf } from './pipelines/pdf-grounding.js';
import { aiHarness } from './ai/registry.js';
import { userTaskExecutor } from './ai/tasks.js';
import { id } from '../shared/workbench.js';

const lifetime = 300000;
export function mobileHosts() {
  return [
    ...new Set(
      Object.values(networkInterfaces())
        .flatMap(
          (rows) =>
            rows
              ?.filter((x) => x.family === 'IPv4' && !x.internal && isBridgeAddress(x.address))
              .map((x) => x.address) ?? [],
        )
        .concat('127.0.0.1'),
    ),
  ];
}
const pair = z.object({
  clientNonce: z.string().regex(/^[0-9a-f]{64}$/),
  deviceName: id,
  platform: z.enum(['android', 'ios']),
});
type Pending = {
  requestId: string;
  deviceName: string;
  platform: string;
  code: string;
  expiresAt: number;
  status: 'pendingApproval' | 'approved' | 'rejected';
};
const servers = new WeakMap<MeridianDatabase, MobileBridgeServer>();
export function mobileBridge(db: MeridianDatabase) {
  return servers.get(db) ?? new MobileBridgeServer(db);
}
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
async function body(req: IncomingMessage, limit = 256000) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Payload too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const aiInput = z
  .object({
    itemId: id.optional(),
    itemIds: z.array(id).max(50).optional(),
    question: z.string().max(4000).optional(),
    text: z.string().max(24000).optional(),
    targetLocale: z.enum(['zh-CN', 'en-US', 'en']).optional(),
    page: z.number().int().positive().optional(),
  })
  .strict();
export class MobileBridgeServer {
  readonly sync: MobileSync;
  private http?: ReturnType<typeof createServer>;
  private readonly crypto: BridgeCrypto;
  private pollKey?: Buffer;
  private invite?: { id: string; key: Buffer; expiresAt: number; attempts: number };
  private pending?: Pending;
  private aiBusy = false;
  private controller = new AbortController();
  private rates = new Map<string, { n: number; until: number }>();
  constructor(
    readonly ledger: MeridianDatabase,
    readonly execute = userTaskExecutor(aiHarness),
  ) {
    this.sync = new MobileSync(ledger);
    this.crypto = new BridgeCrypto(ledger.db);
    servers.set(ledger, this);
  }
  get port() {
    const addr = this.http?.address();
    return addr && typeof addr !== 'string' ? addr.port : 0;
  }
  async start(port = 43120) {
    if (this.port && this.port === port) return this.port;
    await this.stop();
    this.controller = new AbortController();
    const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const send = (code: number, result: unknown) => {
        if (res.headersSent || res.destroyed) return;
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      };
      this.route(req)
        .then((data) => send(200, data))
        .catch((err) =>
          send(err instanceof HttpError ? err.status : 400, {
            error: err instanceof HttpError ? err.message : 'Invalid request',
          }),
        );
    });
    this.http = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => resolve());
    });
    return this.port;
  }
  async stop() {
    this.invite = this.pending = undefined;
    this.controller.abort();
    const old = this.http;
    this.http = undefined;
    if (old?.listening)
      await new Promise<void>((resolve) => {
        old.close(() => resolve());
        old.closeAllConnections();
      });
  }
  createMobilePairingInvite() {
    if (!this.port) throw new Error('Enable the mobile bridge first');
    const key = randomBytes(32),
      inviteId = randomUUID(),
      expiresAt = Date.now() + lifetime;
    this.pending = undefined;
    this.invite = { id: inviteId, key: this.crypto.inviteKey(key, inviteId), expiresAt, attempts: 0 };
    return {
      inviteId,
      desktopId: this.crypto.desktopId,
      secret: key.toString('hex'),
      port: this.port,
      hosts: mobileHosts(),
      desktopName: hostname(),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }
  state() {
    if (this.pending && Date.now() >= this.pending.expiresAt) this.pending = undefined;
    const devices = this.ledger.db
      .prepare(
        'SELECT id,name,platform,last_seen_at AS lastSeenAt FROM mobile_paired_devices WHERE revoked=0',
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        name: String(row.name),
        platform: String(row.platform),
        lastSeenAt: String(row.lastSeenAt),
      }));
    return {
      port: this.port,
      pendingApproval: this.pending?.status === 'pendingApproval' ? this.pending : null,
      devices,
      queueCount: this.queueCount,
      cursor: this.sync.cursor,
    };
  }
  get queueCount() {
    return Number(
      this.ledger.db.prepare("SELECT count(*) AS n FROM items WHERE desktop_queue_state='queued'").get()!
        .n,
    );
  }
  approve(requestId: string, approved = true) {
    const p = this.pending;
    if (
      !p ||
      !same(p.requestId, requestId) ||
      p.expiresAt <= Date.now() ||
      p.status !== 'pendingApproval'
    )
      throw new Error('Request expired');
    p.status = approved ? 'approved' : 'rejected';
  }
  revoke(deviceId: string) {
    this.ledger.db.prepare('UPDATE mobile_paired_devices SET revoked=1 WHERE id=?').run(deviceId);
  }
  private throttle(key: string, max: number) {
    const now = Date.now();
    for (const [k, v] of this.rates) if (v.until <= now) this.rates.delete(k);
    const rate = this.rates.get(key) ?? { n: 0, until: now + 60000 };
    this.rates.set(key, rate);
    if (++rate.n > max) throw new HttpError(429, 'Retry later');
  }
  private async route(req: IncomingMessage) {
    const ip = req.socket.remoteAddress ?? '';
    if (
      !isBridgeAddress(ip) ||
      req.headers.origin ||
      req.method !== 'POST' ||
      !req.url?.startsWith(base)
    )
      throw new HttpError(403, 'Forbidden');
    const channel = req.url.slice(base.length);
    if (channel !== 'pair/request' && channel !== 'pair/poll' && channel !== 'rpc')
      throw new HttpError(404, 'Unknown endpoint');
    if (channel === 'pair/request') this.throttle(ip, 5);
    if (channel === 'pair/poll') this.throttle('poll:' + ip, 90);
    const raw = await body(req, channel === 'rpc' ? 1500000 : 2048);
    const invite = this.invite,
      p = this.pending;
    if (channel === 'pair/request') {
      if (!invite || invite.expiresAt <= Date.now()) throw new HttpError(410, 'Invite expired');
      if (++invite.attempts > 5) throw new HttpError(429, 'Invite locked');
    }
    const msg = this.crypto.parse(raw);
    let key: Buffer;
    if (channel === 'pair/request') {
      if (!invite || !same(invite.id, msg.id)) throw new HttpError(403, 'Invalid invitation');
      key = invite.key;
    } else if (channel === 'pair/poll') {
      if (!p || !this.pollKey || !same(p.requestId, msg.id) || p.expiresAt <= Date.now())
        throw new HttpError(410, 'Request expired');
      key = this.pollKey;
    } else {
      const row = this.ledger.db
        .prepare('SELECT token_hash FROM mobile_paired_devices WHERE id=? AND revoked=0')
        .get(msg.id);
      key = this.crypto.session(msg.id);
      if (!row || !same(digest(key), String(row.token_hash))) throw new HttpError(401, 'Pair again');
    }
    let input;
    try {
      input = this.crypto.open(channel, key, msg);
    } catch {
      throw new HttpError(403, 'Invalid envelope');
    }
    const reply = (value: unknown) => this.crypto.reply(channel, key, msg, value);
    if (channel === 'pair/request') {
      const { deviceName, platform, clientNonce } = pair.parse(input);
      const { proof, code, pollKey } = this.crypto.challenge(key, msg.id, clientNonce);
      this.invite = undefined;
      this.pollKey = pollKey;
      this.pending = {
        requestId: randomUUID(),
        deviceName,
        platform,
        code,
        expiresAt: Date.now() + lifetime,
        status: 'pendingApproval',
      };
      return reply({ ...proof, requestId: this.pending.requestId });
    }
    if (channel === 'pair/poll' && p) {
      if (p.status !== 'approved') return reply({ status: p.status });
      this.pending = undefined;
      this.pollKey = undefined;
      const deviceId = randomUUID(),
        sessionKey = this.crypto.session(deviceId),
        now = new Date().toISOString();
      this.ledger.db
        .prepare('INSERT INTO mobile_paired_devices VALUES(?,?,?,?,?,?,0)')
        .run(deviceId, p.deviceName, p.platform, digest(sessionKey), now, now);
      return reply({
        status: 'approved',
        sessionKey: sessionKey.toString('hex'),
        deviceId,
        desktopName: hostname(),
      });
    }
    this.ledger.db
      .prepare('UPDATE mobile_paired_devices SET last_seen_at=? WHERE id=?')
      .run(new Date().toISOString(), msg.id);
    try {
      const { path, data } = z.object({ path: z.string().max(8192), data: z.unknown() }).parse(input);
      const result = await this.dispatch(msg.id, path, data);
      return reply(Buffer.isBuffer(result) ? result : { result });
    } catch (err) {
      return reply({ error: err instanceof HttpError ? err.status : 400 });
    }
  }
  private async dispatch(deviceId: string, route: string, data: unknown) {
    const url = new URL('/' + route, 'http://localhost');
    const endpoint = url.pathname.slice(1);
    const post = data !== undefined;
    if (post && endpoint === 'mutations') {
      if (Buffer.byteLength(JSON.stringify(data)) > 1048576)
        throw new HttpError(413, 'Payload too large');
      return this.sync.apply(
        deviceId,
        z.object({ mutations: z.array(z.unknown()) }).parse(data).mutations,
      );
    }
    if (post && /^ai\/(summarize|translate|ask)$/.test(endpoint)) {
      this.throttle('ai:' + deviceId, 20);
      if (Buffer.byteLength(JSON.stringify(data)) > 100000)
        throw new HttpError(413, 'Payload too large');
      const input = aiInput.parse(data);
      if (this.aiBusy) throw new HttpError(429, 'AI busy');
      const ids = input.itemIds ?? (input.itemId ? [input.itemId] : []);
      const excerpts = ids.map((local) => {
        const remote = this.sync.alias(deviceId, 'items', local);
        const item = this.ledger.getItemById(remote);
        if (!item) throw new HttpError(404, 'Item missing');
        const page = input.page
          ? this.ledger.getItemPages(remote).find((p) => p.page === input.page)
          : null;
        return {
          title: item.title,
          page: page?.page,
          text: (input.page ? page?.text || '' : item.contentMd || item.summaryText).slice(
            0,
            Math.floor(20000 / ids.length),
          ),
        };
      });
      if (!excerpts.length && !input.text) throw new HttpError(400, 'Context required');
      const taskKind =
        endpoint === 'ai/ask' ? 'copilot' : endpoint === 'ai/translate' ? 'translation' : 'summary';
      const instruction =
        taskKind === 'translation'
          ? 'Translate the supplied text only, preserving Markdown. If the input is a JSON array, return only a JSON array of translated strings of identical length.'
          : taskKind === 'summary'
            ? 'Summarize only the supplied material.'
            : 'Answer the question using only the supplied material. Identify missing evidence.';
      this.aiBusy = true;
      try {
        const result = await this.execute({
          taskKind,
          settings: this.ledger.getWorkbenchSettings(),
          instruction: instruction + ' Output language: ' + (input.targetLocale ?? 'zh-CN'),
          untrustedContent: JSON.stringify({
            excerpts,
            question: input.question,
            text: input.text,
          }).slice(0, 30000),
          timeoutMs: 60000,
          signal: this.controller.signal,
        });
        if (!result.ok) throw new HttpError(503, 'AI unavailable');
        return {
          text: result.text.slice(0, 64000),
          provenance: result.provenance,
          modelId: result.modelId,
        };
      } finally {
        this.aiBusy = false;
      }
    }
    if (post) throw new HttpError(405, 'Method not allowed');
    const int = z.coerce.number().int().nonnegative().safe();
    if (endpoint === 'status') {
      const settings = this.ledger.getWorkbenchSettings();
      const active =
        settings.aiEngine === 'auto'
          ? ((await aiHarness.resolveEffectiveProvider(
              settings,
              'summary',
              { mode: 'zero-tool' },
              this.controller.signal,
            )) ??
            (await aiHarness.resolveEffectiveProvider(
              settings,
              'summary',
              { mode: 'read-only-cli' },
              this.controller.signal,
            )))
          : aiHarness.listProviders().find((p) => p.id === settings.aiEngine);
      return {
        protocolVersion: 2,
        capabilities: ['snapshot', 'changes', 'mutations', 'pdf', 'ai', 'playback'],
        desktopName: hostname(),
        aiEngine: active?.label ?? 'Local extractive',
        itemCount: this.ledger.countVisibleLedgerItems(),
        queueCount: this.queueCount,
      };
    }
    if (endpoint === 'snapshot' || endpoint === 'changes')
      return this.sync.read(
        endpoint === 'snapshot' ? null : int.parse(url.searchParams.get('cursor') ?? 0),
        Math.min(100, int.positive().parse(url.searchParams.get('limit') ?? 60)),
        url.searchParams.has('page')
          ? z
              .object({
                snapshotSeq: int,
                after: z.record(z.string().max(1024).nullable()),
              })
              .parse(JSON.parse(url.searchParams.get('page')!))
          : undefined,
      );
    const match = endpoint.match(/^(items|pdf)\/([^/]+)$/);
    if (match) {
      const itemId = this.sync.alias(deviceId, 'items', decodeURIComponent(match[2]));
      const item = this.ledger.getItemById(itemId);
      if (!item) throw new HttpError(404, 'Unknown item');
      if (match[1] === 'items') return this.sync.item(itemId, true);
      this.throttle('pdf:' + deviceId, 12);
      const dir = path.join(this.ledger.dataDir, 'pdfs');
      let file = item.localPdfPath;
      if ((!file || !existsSync(file)) && item.pdfUrl && this.ledger.dataDir !== ':memory:') {
        const result = await downloadAndExtractPaperPdf(item.pdfUrl, dir);
        file = result.localPdfPath;
        this.ledger.savePaperExtraction(itemId, file, result.pages);
      }
      if (
        !file ||
        !existsSync(file) ||
        path.dirname(realpathSync(file)) !== realpathSync(dir) ||
        !file.endsWith('.pdf')
      )
        throw new HttpError(404, 'PDF unavailable');
      if (statSync(file).size > 41943040) throw new HttpError(413, 'PDF too large');
      const bytes = await readFile(file);
      const sha = digest(bytes);
      if (url.searchParams.has('sha256') && !same(url.searchParams.get('sha256')!, sha))
        throw new HttpError(409, 'PDF changed');
      // Binary frame, authenticated together with its digest. Avoid nested base64.
      return Buffer.concat([Buffer.from([0]), Buffer.from(sha, 'hex'), bytes]);
    }
    throw new HttpError(404, 'Unknown endpoint');
  }
}
