/**
 * How Murmure reads the Markdown files of Interlocuteurs.
 *
 * Both are private apps with separate databases, and the host only lets a
 * top-level navigation cross from one to the other. Murmure therefore opens
 * /murmure here in the same tab, and this page returns to Murmure with the
 * answer in the URL fragment, which no server receives. The answer is
 * encrypted for a one-time key that never leaves Murmure's tab.
 *
 * Keep identical to src/lib/murmure-bridge.ts at the root of the repository.
 */

export const BRIDGE_PATH = "/murmure";
/** Query marker on the way back, so Murmure notices a lost fragment. */
export const BRIDGE_RETURN = "depuis=interlocuteurs";
/** Query marker when the reader gives up and goes back. */
export const BRIDGE_ABANDON = "depuis=abandon";
/** Longest fragment carried back; browsers accept at least 1 MiB. */
export const BRIDGE_MAX_CHARS = 900_000;
/** Longest transcript Murmure summarizes (over 8 h of speech); the same limit as its REPORT_MAX_CHARS. */
export const BRIDGE_MAX_TEXT = 1_000_000;
const MAX_PLAIN_BYTES = 12 * 1024 * 1024;

export type BridgeSurface = "mobile" | "ipad" | "desktop";

export type BridgeFile = {
  id: string;
  filename: string;
  title: string;
  startedAt: string;
  durationSec: number;
  speakers: string[];
  speakerCount: number;
  size: number;
  updatedAt: string;
};

/** [speaker index, start ms, end ms, text, flags: 1 overlap, 2 short turn] */
export type BridgeSegment = [number, number, number, string, number];

export type BridgeContent = {
  file: BridgeFile;
  content: string;
  segments?: { method: string; speakers: string[]; list: BridgeSegment[] };
};

export type BridgeError = "other_viewer" | "not_found" | "too_large" | "unavailable";

export type BridgeAnswer = {
  nonce: string;
  viewer: string;
  error?: BridgeError;
  list?: { files: BridgeFile[]; more: boolean; offset: number };
  contents: BridgeContent[];
};

export type BridgeRequest = {
  nonce: string;
  viewer: string;
  key: string;
  surface: BridgeSurface;
  offset: number;
  fileId: string | null;
};

export const isBridgeNonce = (v: string) => /^[A-Za-z0-9_-]{22,64}$/.test(v);
export const isViewerTag = (v: string) => /^[a-f0-9]{32}$/.test(v);
export const isBridgeFileId = (v: string) => /^[a-zA-Z0-9_-]{8,80}$/.test(v);
const isSurface = (v: string | null): v is BridgeSurface => v === "mobile" || v === "ipad" || v === "desktop";

export function bridgeQuery(r: BridgeRequest): string {
  const q = new URLSearchParams({ n: r.nonce, v: r.viewer, k: r.key, s: r.surface });
  if (r.offset) q.set("o", String(r.offset));
  if (r.fileId) q.set("f", r.fileId);
  return q.toString();
}

/** Whether a fragment looks like a sealed answer. */
export const isSealedAnswer = (fragment: string) => /^[zp]1\.[A-Za-z0-9_-]{87}\./.test(fragment);

export function parseBridgeQuery(search: string): BridgeRequest | null {
  const q = new URLSearchParams(search);
  const nonce = q.get("n") ?? "";
  const viewer = q.get("v") ?? "";
  const key = q.get("k") ?? "";
  const surface = q.get("s");
  const offset = Number(q.get("o") ?? 0);
  const fileId = q.get("f");
  if (!isBridgeNonce(nonce) || !isViewerTag(viewer) || !/^[A-Za-z0-9_-]{87}$/.test(key) || !isSurface(surface)) return null;
  if (!Number.isInteger(offset) || offset < 0 || offset >= 1_000_000) return null;
  if (fileId !== null && !isBridgeFileId(fileId)) return null;
  return { nonce, viewer, key, surface, offset, fileId };
}

/* ---------- encoding ---------- */

type Bytes = Uint8Array<ArrayBuffer>;

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64(text: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("bad encoding");
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const utf8 = (text: string): Bytes => new TextEncoder().encode(text) as Bytes;

async function pipe(bytes: Bytes, stream: CompressionStream | DecompressionStream): Promise<Bytes> {
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => undefined);
  writer.close().catch(() => undefined);
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_PLAIN_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("too large");
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const canCompress = () => typeof CompressionStream !== "undefined" && typeof DecompressionStream !== "undefined";

/* ---------- encryption ---------- */

const CURVE = { name: "ECDH", namedCurve: "P-256" };

export type BridgeKeys = { publicKey: string; privateKey: JsonWebKey };

export function newBridgeNonce(): string {
  return toB64(crypto.getRandomValues(new Uint8Array(18)));
}

export async function newBridgeKeys(): Promise<BridgeKeys> {
  const pair = await crypto.subtle.generateKey(CURVE, true, ["deriveKey"]);
  return {
    publicKey: toB64(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

async function sharedKey(own: CryptoKey, other: string, use: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const pub = await crypto.subtle.importKey("raw", fromB64(other), CURVE, false, []);
  return crypto.subtle.deriveKey({ name: "ECDH", public: pub }, own, { name: "AES-GCM", length: 256 }, false, [use]);
}

/** The answer as a URL fragment that only the holder of the private key reads. */
export async function sealAnswer(answer: BridgeAnswer, publicKey: string): Promise<string> {
  const pair = await crypto.subtle.generateKey(CURVE, false, ["deriveKey"]);
  const key = await sharedKey(pair.privateKey, publicKey, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const zipped = canCompress();
  const plain = zipped ? await pipe(utf8(JSON.stringify(answer)), new CompressionStream("gzip")) : utf8(JSON.stringify(answer));
  const kind = zipped ? "z1" : "p1";
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(`${kind}|${answer.nonce}`) }, key, plain);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return [kind, toB64(pub), toB64(iv), toB64(new Uint8Array(sealed))].join(".");
}

export async function openAnswer(fragment: string, nonce: string, privateKey: JsonWebKey): Promise<BridgeAnswer> {
  const [kind, pub, iv, sealed, ...rest] = fragment.split(".");
  if ((kind !== "z1" && kind !== "p1") || !pub || !iv || !sealed || rest.length) throw new Error("bad answer");
  const own = await crypto.subtle.importKey("jwk", privateKey, CURVE, false, ["deriveKey"]);
  const key = await sharedKey(own, pub, "decrypt");
  const opened = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv), additionalData: utf8(`${kind}|${nonce}`) }, key, fromB64(sealed)),
  );
  const plain = kind === "z1" ? await pipe(opened, new DecompressionStream("gzip")) : opened;
  const answer = JSON.parse(new TextDecoder().decode(plain)) as BridgeAnswer;
  if (!answer || answer.nonce !== nonce || !Array.isArray(answer.contents)) throw new Error("bad answer");
  return answer;
}
