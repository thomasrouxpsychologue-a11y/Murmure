/** Browser side of « Depuis Interlocuteurs ». See murmure-bridge.ts. */

import { readJsonResponse } from "./http-json";
import { fileDiarization, fileTranscript, isBridgeFile } from "./interlocuteurs-file";
import {
  BRIDGE_PATH,
  bridgeQuery,
  newBridgeKeys,
  newBridgeNonce,
  openAnswer,
  type BridgeAnswer,
  type BridgeContent,
  type BridgeError,
  type BridgeFile,
  type BridgeSurface,
} from "./murmure-bridge";
import { HANDOFF_TYPE, INTERLOCUTEURS_LIVE_URL, type InterlocuteursHandoffV1 } from "./sister-apps";

const PENDING_KEY = "murmure-interlocuteurs-pending";
const PENDING_TTL_MS = 10 * 60 * 1000;

type Pending = { nonce: string; viewer: string; privateKey: JsonWebKey; fileId: string | null; at: number };

export type FileList = { files: BridgeFile[]; more: boolean; offset: number; contents: Map<string, BridgeContent> };

export type BridgeReturn =
  | { kind: "list"; list: FileList }
  | { kind: "file"; content: BridgeContent }
  | { kind: "error"; message: string };

const ERRORS: Record<BridgeError, string> = {
  other_viewer: "Le compte connecté à Interlocuteurs n’est pas celui de Murmure. Utilisez le même compte dans les deux apps.",
  not_found: "Ce fichier n’est plus dans Interlocuteurs. Actualisez la liste.",
  too_large: "Ce fichier est trop volumineux pour être transmis. Téléchargez-le depuis l’historique d’Interlocuteurs, puis importez-le ici.",
  unavailable: "Interlocuteurs est indisponible pour le moment. Réessayez.",
};
const LOST = "La réponse d’Interlocuteurs n’est pas arrivée. Réessayez.";

/** Leave for Interlocuteurs, which comes back to this tab with the answer. */
export async function askInterlocuteurs(surface: BridgeSurface, opts: { offset?: number; fileId?: string } = {}): Promise<void> {
  if (typeof crypto === "undefined" || !crypto.subtle) throw new Error("Ce navigateur ne permet pas de lire les fichiers d’Interlocuteurs.");
  const nonce = newBridgeNonce();
  let res: Response;
  try {
    res = await fetch(`/api/interlocuteurs?n=${nonce}`, { cache: "no-store", credentials: "include", redirect: "manual" });
  } catch {
    throw new Error("Connexion impossible. Vérifiez le réseau puis réessayez.");
  }
  if (res.type === "opaqueredirect") throw new Error("Session Cursor expirée — rouvrez l’app depuis Cursor puis réessayez.");
  const data = await readJsonResponse<{ viewer?: string; error?: string }>(res, "Lecture impossible");
  if (!res.ok || !data.viewer) throw new Error(data.error || "Lecture impossible. Réessayez.");

  const { publicKey, privateKey } = await newBridgeKeys();
  const fileId = opts.fileId ?? null;
  const pending: Pending = { nonce, viewer: data.viewer, privateKey, fileId, at: Date.now() };
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch {
    throw new Error("Le stockage du navigateur est bloqué. Autorisez-le pour lire les fichiers d’Interlocuteurs.");
  }

  const { hostname, port } = window.location;
  const local = hostname === "localhost" || hostname === "127.0.0.1";
  const query = bridgeQuery({ nonce, viewer: data.viewer, key: publicKey, surface, offset: opts.offset ?? 0, fileId });
  window.location.assign(local ? `http://${hostname}:3010${BRIDGE_PATH}?${query}&p=${port || "80"}` : `${INTERLOCUTEURS_LIVE_URL}${BRIDGE_PATH}?${query}`);
}

function takePending(): Pending | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    const p = raw ? (JSON.parse(raw) as Pending) : null;
    return p && Date.now() - p.at < PENDING_TTL_MS ? p : null;
  } catch {
    return null;
  }
}

const isContent = (c: BridgeContent) => !!c && isBridgeFile(c.file) && typeof c.content === "string" && c.content.trim() !== "";

export async function readAnswer(fragment: string, pending: Pending | null): Promise<BridgeReturn> {
  if (!pending || !fragment) return { kind: "error", message: LOST };
  let answer: BridgeAnswer;
  try {
    answer = await openAnswer(fragment, pending.nonce, pending.privateKey);
  } catch {
    return { kind: "error", message: LOST };
  }
  if (answer.viewer !== pending.viewer) return { kind: "error", message: ERRORS.other_viewer };
  if (answer.error) return { kind: "error", message: ERRORS[answer.error] ?? ERRORS.unavailable };
  const contents = answer.contents.filter(isContent);
  if (pending.fileId) {
    const content = contents.find((c) => c.file.id === pending.fileId);
    return content ? { kind: "file", content } : { kind: "error", message: LOST };
  }
  if (!answer.list || !Array.isArray(answer.list.files)) return { kind: "error", message: LOST };
  return {
    kind: "list",
    list: {
      files: answer.list.files.filter(isBridgeFile),
      more: Boolean(answer.list.more),
      offset: Number(answer.list.offset) || 0,
      contents: new Map(contents.map((c) => [c.file.id, c])),
    },
  };
}

let taken: Promise<BridgeReturn> | null = null;

/** The answer this page was opened with, read once. Null on a normal visit. */
export function takeInterlocuteursReturn(): Promise<BridgeReturn> | null {
  if (taken) return taken;
  const url = new URL(window.location.href);
  const pending = takePending();
  if (url.searchParams.get("depuis") !== "interlocuteurs") return null;
  const fragment = url.hash.slice(1);
  window.history.replaceState(window.history.state, "", url.pathname);
  taken = readAnswer(fragment, pending);
  return taken;
}

/** True for the one caller that handles the answer. */
export function dropInterlocuteursReturn(): boolean {
  const mine = taken !== null;
  taken = null;
  return mine;
}

/** The same payload « Ouvrir Murmure · résumé » sends. */
export function handoffFromFile(c: BridgeContent, surface: BridgeSurface): InterlocuteursHandoffV1 {
  return {
    type: HANDOFF_TYPE,
    title: c.file.title.trim() || "Diarisation",
    createdAt: c.file.startedAt,
    transcript: fileTranscript(c.content) || c.content.trim(),
    diarizationMd: c.content.trim(),
    diarization: fileDiarization(c),
    source: "interlocuteurs",
    surface: surface === "desktop" ? "desktop" : "mobile",
  };
}
