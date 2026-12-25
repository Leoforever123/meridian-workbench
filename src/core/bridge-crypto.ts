import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
} from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  aad,
  pairContext,
  sas,
  transcript,
  type Channel,
  type Envelope,
} from '../shared/bridge-wire.js';

export const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function same(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const derive = (key: Buffer, salt: string, info: string) =>
  Buffer.from(hkdfSync('sha256', key, salt, info, 32));
const wire = z
  .object({
    id: z.string().uuid(),
    timestamp: z.number().int().safe(),
    nonce: z.string().regex(/^[a-f0-9]{24}$/),
    box: z.string().min(24),
  })
  .strict();
const skew = 120000;

export class BridgeCrypto {
  private readonly seed: Buffer;
  private readonly signingKey;
  readonly publicKey: string;
  readonly desktopId: string;
  constructor(private readonly db: DatabaseSync) {
    db.prepare('INSERT OR IGNORE INTO bridge_identity VALUES(1,?)').run(randomBytes(32));
    this.seed = Buffer.from(
      db.prepare('SELECT seed FROM bridge_identity WHERE singleton=1').get()!.seed as Uint8Array,
    );
    // Ed25519 PKCS#8 AlgorithmIdentifier followed by the 32-byte seed.
    this.signingKey = createPrivateKey({
      format: 'der',
      type: 'pkcs8',
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        derive(this.seed, '', 'meridian/sign/v2'),
      ]),
    });
    const raw = createPublicKey(this.signingKey).export({ format: 'der', type: 'spki' }).subarray(-32);
    this.publicKey = raw.toString('hex');
    this.desktopId = digest(raw);
  }
  inviteKey(secret: Buffer, id: string) {
    return derive(secret, id, pairContext(this.desktopId, id));
  }
  challenge(key: Buffer, id: string, clientNonce: string) {
    const serverNonce = randomBytes(32).toString('hex');
    const text = transcript(this.desktopId, id, clientNonce, serverNonce);
    return {
      proof: {
        serverNonce,
        publicKey: this.publicKey,
        signature: sign(null, Buffer.from(text), this.signingKey).toString('hex'),
      },
      code: sas(createHmac('sha256', key).update(text).digest()),
      pollKey: derive(key, text, 'meridian/approval/v2'),
    };
  }
  session(id: string) {
    return derive(this.seed, id, 'meridian/device/v2');
  }
  parse(raw: unknown) {
    return wire.parse(raw);
  }
  open(channel: Channel, key: Buffer, msg: Envelope) {
    const now = Date.now();
    if (Math.abs(now - msg.timestamp) > skew) throw Error('Expired');
    const bytes = Buffer.from(msg.box, 'base64');
    const cipher = createDecipheriv('chacha20-poly1305', key, Buffer.from(msg.nonce, 'hex'), {
      authTagLength: 16,
    });
    cipher.setAAD(Buffer.from(aad(channel, msg)), { plaintextLength: bytes.length - 16 });
    cipher.setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([cipher.update(bytes.subarray(0, -16)), cipher.final()]);
    // Record only authenticated nonces, before dispatch. Keep the replay
    // window across server restarts and allow concurrent unordered reads.
    this.db.prepare('DELETE FROM bridge_nonces WHERE expires < ?').run(now);
    if (
      !this.db
        .prepare('INSERT OR IGNORE INTO bridge_nonces VALUES(?,?,?)')
        .run(msg.id, msg.nonce, msg.timestamp + skew).changes
    )
      throw Error('Replay');
    return JSON.parse(plain.toString('utf8'));
  }
  reply(channel: Channel, key: Buffer, request: Envelope, result: unknown) {
    const nonce = randomBytes(12);
    const header = { id: request.id, timestamp: Date.now(), nonce: nonce.toString('hex') };
    const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    const plain = Buffer.isBuffer(result) ? result : Buffer.from(JSON.stringify(result));
    cipher.setAAD(Buffer.from(aad(channel, header, request.nonce)), { plaintextLength: plain.length });
    return {
      ...header,
      box: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('base64'),
    };
  }
}
