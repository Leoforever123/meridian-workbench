// Canonical UTF-8 encodings shared by the Node and native implementations.
export const bridgePath = '/api/mobile/v2/';
export type Envelope = { id: string; timestamp: number; nonce: string; box: string };
export type Channel = 'pair/request' | 'pair/poll' | 'rpc';
export const pairContext = (desktopId: string, inviteId: string) =>
  JSON.stringify(['meridian/pair/v2', desktopId, inviteId]);
export const transcript = (
  desktopId: string,
  inviteId: string,
  clientNonce: string,
  serverNonce: string,
) => JSON.stringify([desktopId, inviteId, clientNonce, serverNonce]);
export const aad = (
  channel: Channel,
  { id, timestamp, nonce }: Omit<Envelope, 'box'>,
  replyTo?: string,
) => JSON.stringify(['meridian/v2', channel, id, timestamp, nonce, replyTo ?? null]);
export const sas = (mac: Uint8Array) =>
  String(new DataView(mac.buffer, mac.byteOffset).getUint32(0) % 1000000).padStart(6, '0');
