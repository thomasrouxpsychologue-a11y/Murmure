/** Browser side of « Depuis Interlocuteurs ». See murmure-bridge.ts. */

import { readJsonResponse } from "./http-json";
import { fileDiarization, fileTranscript, isBridgeFile } from "./interlocuteurs-file";
import {
  BRIDGE_MAX_TEXT,
  BRIDGE_PATH,
  bridgeQuery,
  isSealedAnswer,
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
const ASK_TIMEOUT_MS = 20_000;

export type BridgeAsk = { offset?: number; fileId?: string };

type Pending = { nonce: string; viewer: string; privateKey: JsonWebKey; fileId: string | null; offset?: number; surface?: BridgeSurface; at: number };

export type FileList = { files: BridgeFile[]; more: boolean; offset: number; contents: Map<string, BridgeContent> };

/** What the reader can do after a failure. */
export type BridgeProblem = { message: string; retry?: BridgeAsk; signIn?: boolean; manual?: boolean };

export type BridgeReturn =
  | { kind: "list"; list: FileList }
  | { kind: "file"; content: BridgeContent }
  | { kind: "error"; problem: BridgeProblem };

const ERRORS: Record<BridgeError, string> = {
  other_viewer: "Le compte connecté à Interlocuteurs n’est pas celui de Murmure. Utilisez le même compte dans les deux apps.",
  not_found: "Ce fichier n’est plus dans Interlocuteurs. Actualisez la liste.",
  too_large: "Ce fichier est trop long pour Murmure, qui résume au plus 1 000 000 caractères (plus de 8 heures d’enregistrement). Découpez l’enregistrement dans Interlocuteurs, puis diarisez chaque morceau.",
  unavailable: "Interlocuteurs est indisponible pour le moment. Réessayez.",
};
export const LOST_MESSAGE =
  "Les fichiers d’Interlocuteurs ne sont pas arrivés jusqu’à Murmure. Cela peut arriver quand la connexion a dû être renouvelée en route. Réessayez, ou téléchargez le fichier .md depuis l’historique d’Interlocuteurs et importez-le ici.";
const EXPIRED = "Votre session Murmure a expiré. Rouvrez-la, puis touchez de nouveau « Depuis Interlocuteurs ».";

export class BridgeFailure extends Error {
  constructor(readonly problem: BridgeProblem) {
    super(problem.message);
  }
}

const isLocal = () => window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";

export function interlocuteursOrigin(): string {
  return isLocal() ? `http://${window.location.hostname}:3010` : INTERLOCUTEURS_LIVE_URL;
}

/** The host's own sign-in, which comes back to this page. */
export function reopenSession(): void {
  const path = window.location.pathname;
  window.location.assign(isLocal() ? path : `/__cursor/sign-in?return_to=${encodeURIComponent(path)}`);
}

async function viewerTagFor(nonce: string, retry: BridgeAsk): Promise<string> {
  const expired = new BridgeFailure({ message: EXPIRED, signIn: true });
  const failed = (message: string) => new BridgeFailure({ message, retry, manual: true });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ASK_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetch(`/api/interlocuteurs?n=${nonce}`, {
        cache: "no-store",
        credentials: "include",
        redirect: "manual",
        headers: { Accept: "application/json" },
        signal: stop.signal,
      });
    } catch {
      throw failed("Connexion impossible. Vérifiez le réseau puis réessayez.");
    }
    if (res.type === "opaqueredirect" || res.status === 401) throw expired;
    let data: { viewer?: string; error?: string };
    try {
      data = await readJsonResponse(res, "Lecture impossible");
    } catch (err) {
      if (res.ok || res.status === 403) throw expired;
      throw failed(err instanceof Error ? err.message : "Lecture impossible. Réessayez.");
    }
    if (!res.ok || !data.viewer) throw failed(data.error || "Lecture impossible. Réessayez.");
    return data.viewer;
  } finally {
    clearTimeout(timer);
  }
}

/** Leave for Interlocuteurs, which comes back to this tab with the answer. */
export async function askInterlocuteurs(surface: BridgeSurface, opts: BridgeAsk = {}): Promise<void> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new BridgeFailure({ message: "Ce navigateur ne permet pas de lire les fichiers d’Interlocuteurs.", manual: true });
  }
  const nonce = newBridgeNonce();
  const viewer = await viewerTagFor(nonce, opts);
  const { publicKey, privateKey } = await newBridgeKeys();
  const fileId = opts.fileId ?? null;
  const offset = opts.offset ?? 0;
  const pending: Pending = { nonce, viewer, privateKey, fileId, offset, surface, at: Date.now() };
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch {
    throw new BridgeFailure({ message: "Le stockage du navigateur est bloqué. Autorisez-le pour lire les fichiers d’Interlocuteurs.", manual: true });
  }

  const query = bridgeQuery({ nonce, viewer, key: publicKey, surface, offset, fileId });
  window.location.assign(`${interlocuteursOrigin()}${BRIDGE_PATH}?${query}${isLocal() ? `&p=${window.location.port || "80"}` : ""}`);
}

/** The request this tab left with, forgotten unless `keep`. */
export function takePending(keep = false): Pending | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (!keep) sessionStorage.removeItem(PENDING_KEY);
    const p = raw ? (JSON.parse(raw) as Pending) : null;
    return p && typeof p.nonce === "string" && Date.now() - p.at < PENDING_TTL_MS ? p : null;
  } catch {
    return null;
  }
}

const isContent = (c: BridgeContent) => !!c && isBridgeFile(c.file) && typeof c.content === "string" && c.content.trim() !== "";

const askOf = (p: Pending | null): BridgeAsk => (p?.fileId ? { fileId: p.fileId } : { offset: p?.offset ?? 0 });

export const lostProblem = (p: Pending | null): BridgeProblem => ({ message: LOST_MESSAGE, retry: askOf(p), manual: true });

function problemOf(error: BridgeError, p: Pending): BridgeProblem {
  const message = ERRORS[error] ?? ERRORS.unavailable;
  if (error === "too_large") return { message };
  if (error === "not_found") return { message, retry: {} };
  return { message, retry: askOf(p), manual: true };
}

export async function readAnswer(fragment: string, pending: Pending | null): Promise<BridgeReturn> {
  const lost: BridgeReturn = { kind: "error", problem: lostProblem(pending) };
  if (!pending || !fragment) return lost;
  let answer: BridgeAnswer;
  try {
    answer = await openAnswer(fragment, pending.nonce, pending.privateKey);
  } catch {
    return lost;
  }
  if (answer.viewer !== pending.viewer) return { kind: "error", problem: problemOf("other_viewer", pending) };
  if (answer.error) return { kind: "error", problem: problemOf(answer.error, pending) };
  const contents = answer.contents.filter(isContent);
  if (pending.fileId) {
    const content = contents.find((c) => c.file.id === pending.fileId);
    return content ? { kind: "file", content } : lost;
  }
  if (!answer.list || !Array.isArray(answer.list.files)) return lost;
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

/** What this page load says about a round trip. Consumes the pending request, so it is told once. */
function readLanding(): { pending: Pending | null; fragment: string } | null {
  const url = new URL(window.location.href);
  const pending = takePending();
  const marker = url.searchParams.get("depuis");
  const hash = url.hash.slice(1);
  const fragment = marker === "interlocuteurs" || isSealedAnswer(hash) ? hash : "";
  if (marker === "interlocuteurs" || marker === "abandon" || fragment) {
    window.history.replaceState(window.history.state, "", url.pathname);
  }
  if (marker === "abandon") return null;
  if (marker === "interlocuteurs" || fragment) return { pending, fragment };
  // Back in this tab without any trace of the answer, unless the reader used the handoff instead.
  return pending && url.searchParams.get("from") !== "interlocuteurs" ? { pending, fragment: "" } : null;
}

let taken: Promise<BridgeReturn> | null = null;

/** The answer this page was opened with, read once. Null on a normal visit. Never navigates by itself. */
export function takeInterlocuteursReturn(): Promise<BridgeReturn> | null {
  if (taken) return taken;
  const landing = readLanding();
  if (!landing) return null;
  taken = readAnswer(landing.fragment, landing.pending).catch(() => ({ kind: "error", problem: lostProblem(landing.pending) }));
  return taken;
}

/** True for the one caller that handles the answer. */
export function dropInterlocuteursReturn(): boolean {
  const mine = taken !== null;
  taken = null;
  return mine;
}

/** A round trip that ended on the home page: the surface to go back to, if known. */
export function takeStrayReturn(): { surface: BridgeSurface | null } | null {
  const landing = readLanding();
  return landing ? { surface: landing.pending?.surface ?? null } : null;
}

/** Refuse a file Murmure could not summarize. */
export function checkFile(c: BridgeContent): BridgeProblem | null {
  return fileTranscript(c.content).length > BRIDGE_MAX_TEXT ? { message: ERRORS.too_large } : null;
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
