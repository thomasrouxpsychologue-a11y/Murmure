import { Storage, type MutableFile } from "megajs";
import type { DiaryEntry } from "./types";

export const MEGA_FOLDER = "Murmure";
export const BACKUP_PREFIX = "murmure-backup-";

const AUDIO_EXT = new Set([
  "mp3",
  "m4a",
  "aac",
  "wav",
  "ogg",
  "oga",
  "opus",
  "webm",
  "flac",
  "mp4",
  "3gp",
]);

const MIME_BY_EXT: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  webm: "audio/webm",
  flac: "audio/flac",
  mp4: "audio/mp4",
  "3gp": "audio/3gpp",
};

export type MegaAudioItem = {
  nodeId: string;
  name: string;
  path: string;
  size: number;
  mimeType: string;
};

export type MurmureBackup = {
  format: "murmure-backup-v1";
  exportedAt: string;
  /** Cursor identity.sub of the backup owner — restore only for this viewer. */
  ownerSub: string;
  entries: DiaryEntry[];
};

/** Cursor dashboard — update MEGA_EMAIL / MEGA_PASSWORD there (never paste in chat). */
export const CURSOR_SECRETS_URL = "https://cursor.com/dashboard";

export type MegaLoginCode =
  | "ok"
  | "missing"
  | "auth"
  | "mfa"
  | "network"
  | "blocked"
  | "unknown";

export type MegaLoginProbe = {
  configured: boolean;
  ready: boolean;
  code: MegaLoginCode;
  message: string;
  /** Masked email so Thomas can verify the secret without exposing it fully. */
  emailHint?: string;
};

/** Strip accidental quotes / whitespace from Secrets paste (never log the value). */
function sanitizeSecret(raw: string | undefined): string {
  return (raw ?? "")
    .trim()
    .replace(/^\uFEFF/, "")
    .replace(/^["']|["']$/g, "")
    .trim();
}

export function hasMegaCredentials(): boolean {
  return Boolean(
    sanitizeSecret(process.env.MEGA_EMAIL) && sanitizeSecret(process.env.MEGA_PASSWORD),
  );
}

export function maskMegaEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0) return "(e-mail invalide)";
  const user = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const visible = user.slice(0, Math.min(2, user.length));
  return `${visible}***@${domain}`;
}

export function classifyMegaLoginError(err: unknown): {
  code: Exclude<MegaLoginCode, "ok" | "missing">;
  message: string;
} {
  const detail = err instanceof Error ? err.message : String(err ?? "");
  if (/EMFAREQUIRED|-26/i.test(detail)) {
    return {
      code: "mfa",
      message:
        "MEGA demande une double authentification (2FA). Murmure ne peut pas saisir le code 2FA. Désactivez temporairement la 2FA sur le compte MEGA utilisé dans Secrets, ou créez un compte MEGA sans 2FA dédié à Murmure.",
    };
  }
  if (/EBLOCKED|-16/i.test(detail)) {
    return {
      code: "blocked",
      message: "Compte MEGA bloqué côté MEGA. Vérifiez le compte dans l’app MEGA.",
    };
  }
  if (/ENOENT|-9|Wrong password|invalid credentials/i.test(detail)) {
    return {
      code: "auth",
      message:
        "Login MEGA refusé (e-mail ou mot de passe incorrect). Mettez à jour MEGA_EMAIL et MEGA_PASSWORD dans Secrets Cursor — ne les collez pas dans le chat.",
    };
  }
  if (/ECONN|ENOTFOUND|ETIMEDOUT|network|fetch|EAGAIN|-3|ETEMPUNAVAIL|-18/i.test(detail)) {
    return {
      code: "network",
      message: "Réseau MEGA inaccessible ou saturé. Réessayez dans un moment.",
    };
  }
  if (/ERATELIMIT|-4/i.test(detail)) {
    return {
      code: "network",
      message: "MEGA limite temporairement les connexions. Réessayez dans quelques secondes.",
    };
  }
  return {
    code: "unknown",
    message:
      "Connexion MEGA impossible. Vérifiez MEGA_EMAIL / MEGA_PASSWORD dans Secrets Cursor (sans les coller ici).",
  };
}

export class MegaAuthError extends Error {
  code: Exclude<MegaLoginCode, "ok">;
  constructor(code: Exclude<MegaLoginCode, "ok">, message: string) {
    super(message);
    this.name = "MegaAuthError";
    this.code = code;
  }
}

const MEGA_LOGIN_TIMEOUT_MS = 22_000;

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export type MegaCredsInput = { email: string; password: string };

/** Prefer UI-provided creds; fall back to Cursor Secrets env. */
export function resolveMegaCreds(override?: MegaCredsInput | null): MegaCredsInput | null {
  if (override?.email?.trim() && override?.password) {
    return {
      email: sanitizeSecret(override.email).toLowerCase(),
      password: sanitizeSecret(override.password),
    };
  }
  const email = sanitizeSecret(process.env.MEGA_EMAIL).toLowerCase();
  const password = sanitizeSecret(process.env.MEGA_PASSWORD);
  if (!email || !password) return null;
  return { email, password };
}

/** Read optional device-saved creds from request headers (HTTPS private app). */
export function megaCredsFromRequest(request: Request): MegaCredsInput | null {
  const email = request.headers.get("x-murmure-mega-email");
  const password = request.headers.get("x-murmure-mega-password");
  if (!email?.trim() || !password) return null;
  return { email, password };
}

export async function openMegaStorage(override?: MegaCredsInput | null): Promise<Storage> {
  const creds = resolveMegaCreds(override);
  if (!creds?.email || !creds.password) {
    throw new MegaAuthError(
      "missing",
      "Identifiants MEGA manquants. Enregistrez e-mail et mot de passe dans Paramètres Murmure (Compte), ou via Secrets Cursor.",
    );
  }
  const { email, password } = creds;
  const storage = new Storage({
    email,
    password,
    keepalive: false,
  });
  try {
    await withTimeout(
      storage.ready,
      MEGA_LOGIN_TIMEOUT_MS,
      () =>
        new MegaAuthError(
          "network",
          "Login MEGA trop long (délai dépassé). Vérifiez le réseau, le mot de passe, ou une 2FA active — puis réessayez.",
        ),
    );
  } catch (err) {
    if (err instanceof MegaAuthError) throw err;
    const { code, message } = classifyMegaLoginError(err);
    throw new MegaAuthError(code, message);
  }
  try {
    await withTimeout(storage.reload(true), 12_000, () => new Error("reload-timeout"));
  } catch {
    // tree from ready is still usable
  }
  return storage;
}

/** Real login probe — used for honest UI status (secrets ≠ session). */
export async function probeMegaLogin(
  override?: MegaCredsInput | null,
): Promise<MegaLoginProbe> {
  const creds = resolveMegaCreds(override);
  if (!creds) {
    return {
      configured: false,
      ready: false,
      code: "missing",
      message:
        "Identifiants MEGA manquants. Enregistrez-les dans Paramètres Murmure (Compte).",
    };
  }
  const emailHint = maskMegaEmail(creds.email);
  let storage: Storage | undefined;
  try {
    storage = await openMegaStorage(creds);
    return {
      configured: true,
      ready: true,
      code: "ok",
      message: "Session MEGA ouverte.",
      emailHint,
    };
  } catch (err) {
    if (err instanceof MegaAuthError) {
      return {
        configured: err.code !== "missing",
        ready: false,
        code: err.code,
        message: err.message,
        emailHint,
      };
    }
    const classified = classifyMegaLoginError(err);
    return {
      configured: true,
      ready: false,
      code: classified.code,
      message: classified.message,
      emailHint,
    };
  } finally {
    if (storage) await closeMega(storage);
  }
}

/** Sanitize viewer id for a MEGA folder name (per-user isolation). */
export function megaViewerFolderName(viewerSub: string): string {
  const safe = viewerSub.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120);
  return safe || "anonymous";
}

async function ensureMurmureFolder(storage: Storage): Promise<MutableFile> {
  const existing = storage.root.children?.find(
    (c) => c.directory && c.name === MEGA_FOLDER,
  );
  if (existing) return existing;
  return storage.mkdir(MEGA_FOLDER);
}

async function ensureViewerBackupFolder(
  storage: Storage,
  viewerSub: string,
): Promise<MutableFile> {
  const murmure = await ensureMurmureFolder(storage);
  const folderName = megaViewerFolderName(viewerSub);
  const existing = murmure.children?.find(
    (c) => c.directory && c.name === folderName,
  );
  if (existing) return existing;
  return murmure.mkdir(folderName);
}

function backupFileName(date = new Date()): string {
  const stamp = date.toISOString().replace(/[:.]/g, "-");
  return `${BACKUP_PREFIX}${stamp}.json`;
}

export function buildBackup(entries: DiaryEntry[], ownerSub: string): MurmureBackup {
  return {
    format: "murmure-backup-v1",
    exportedAt: new Date().toISOString(),
    ownerSub,
    entries,
  };
}

export function parseBackup(raw: unknown): MurmureBackup {
  if (!raw || typeof raw !== "object") {
    throw new Error("Fichier de sauvegarde invalide.");
  }
  const data = raw as Partial<MurmureBackup>;
  if (data.format !== "murmure-backup-v1" || !Array.isArray(data.entries)) {
    throw new Error("Format de sauvegarde Murmure non reconnu.");
  }
  if (typeof data.ownerSub !== "string" || !data.ownerSub.trim()) {
    throw new Error("Sauvegarde sans propriétaire — ignorez les anciens fichiers partagés.");
  }
  return {
    format: "murmure-backup-v1",
    exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : new Date().toISOString(),
    ownerSub: data.ownerSub.trim(),
    entries: data.entries as DiaryEntry[],
  };
}

export async function uploadBackup(
  storage: Storage,
  backup: MurmureBackup,
  viewerSub: string,
): Promise<{ name: string; bytes: number; folder: string }> {
  if (backup.ownerSub !== viewerSub) {
    throw new Error("Propriétaire de sauvegarde incohérent.");
  }
  const folder = await ensureViewerBackupFolder(storage, viewerSub);
  const name = backupFileName();
  const buffer = Buffer.from(JSON.stringify(backup, null, 2), "utf8");
  await new Promise<void>((resolve, reject) => {
    const stream = folder.upload({ name, size: buffer.length }, buffer);
    stream.on("complete", () => resolve());
    stream.on("error", (err: Error) => reject(err));
  });
  return {
    name,
    bytes: buffer.length,
    folder: `${MEGA_FOLDER}/${megaViewerFolderName(viewerSub)}`,
  };
}

export async function downloadLatestBackup(
  storage: Storage,
  viewerSub: string,
): Promise<{ name: string; backup: MurmureBackup }> {
  const murmure = storage.root.children?.find(
    (c) => c.directory && c.name === MEGA_FOLDER,
  );
  const folderName = megaViewerFolderName(viewerSub);
  const folder = murmure?.children?.find(
    (c) => c.directory && c.name === folderName,
  );
  if (!folder?.children?.length) {
    throw new Error("Aucune sauvegarde Murmure pour votre compte sur MEGA.");
  }
  const files = folder.children
    .filter((c) => !c.directory && c.name?.startsWith(BACKUP_PREFIX) && c.name.endsWith(".json"))
    .sort((a, b) => (b.name ?? "").localeCompare(a.name ?? ""));
  const latest = files[0];
  if (!latest) {
    throw new Error("Aucune sauvegarde Murmure trouvée pour votre compte.");
  }
  const buf = await latest.downloadBuffer({});
  const text = buf.toString("utf8");
  const backup = parseBackup(JSON.parse(text));
  if (backup.ownerSub !== viewerSub) {
    throw new Error("Cette sauvegarde appartient à un autre compte.");
  }
  return { name: latest.name ?? "backup.json", backup };
}

export async function closeMega(storage: Storage): Promise<void> {
  try {
    await storage.close();
  } catch {
    // ignore close errors
  }
}

function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i < 0) return "";
  return name.slice(i + 1).toLowerCase();
}

export function isAudioFileName(name: string | null | undefined): boolean {
  if (!name) return false;
  return AUDIO_EXT.has(extensionOf(name));
}

export function mimeForAudioName(name: string): string {
  return MIME_BY_EXT[extensionOf(name)] ?? "application/octet-stream";
}

function walkAudio(
  node: MutableFile,
  pathParts: string[],
  out: MegaAudioItem[],
  limit: number,
) {
  if (out.length >= limit) return;
  const kids = node.children ?? [];
  for (const child of kids) {
    if (out.length >= limit) break;
    const name = child.name ?? "sans-nom";
    const nextPath = [...pathParts, name];
    if (child.directory) {
      walkAudio(child, nextPath, out, limit);
      continue;
    }
    if (!isAudioFileName(name) || !child.nodeId) continue;
    out.push({
      nodeId: child.nodeId,
      name,
      path: nextPath.join("/"),
      size: child.size ?? 0,
      mimeType: mimeForAudioName(name),
    });
  }
}

function normalizeFolderHint(raw: string): string {
  return raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\\/g, "/");
}

function findChildDir(parent: MutableFile, part: string): MutableFile | undefined {
  const lower = part.toLowerCase();
  return parent.children?.find(
    (c) => c.directory && (c.name ?? "").toLowerCase() === lower,
  );
}

function findDirByNameDeep(node: MutableFile, name: string): MutableFile | null {
  const lower = name.toLowerCase();
  for (const child of node.children ?? []) {
    if (!child.directory) continue;
    if ((child.name ?? "").toLowerCase() === lower) return child;
    const nested = findDirByNameDeep(child, name);
    if (nested) return nested;
  }
  return null;
}

/** Collect directory names (BFS) for fuzzy match + diagnostics. */
function collectDirectories(
  node: MutableFile,
  pathParts: string[],
  out: { node: MutableFile; path: string; name: string }[],
  limit: number,
) {
  if (out.length >= limit) return;
  for (const child of node.children ?? []) {
    if (out.length >= limit) break;
    if (!child.directory) continue;
    const name = child.name ?? "sans-nom";
    const path = [...pathParts, name].join("/");
    out.push({ node: child, path, name });
    collectDirectories(child, [...pathParts, name], out, limit);
  }
}

function rootFolderNames(storage: Storage, max = 12): string[] {
  const names =
    storage.root.children
      ?.filter((c) => c.directory && c.name)
      .map((c) => c.name as string) ?? [];
  return names.slice(0, max);
}

function fuzzyFindDir(
  storage: Storage,
  hint: string,
): { node: MutableFile; path: string } | null {
  const needle = hint.toLowerCase();
  const dirs: { node: MutableFile; path: string; name: string }[] = [];
  collectDirectories(storage.root, [], dirs, 400);
  if (dirs.length === 0) return null;

  const exact = dirs.find((d) => d.name.toLowerCase() === needle);
  if (exact) return { node: exact.node, path: exact.path };

  const endsWith = dirs.find(
    (d) =>
      d.path.toLowerCase() === needle ||
      d.path.toLowerCase().endsWith("/" + needle),
  );
  if (endsWith) return { node: endsWith.node, path: endsWith.path };

  const includes = dirs.filter(
    (d) =>
      d.name.toLowerCase().includes(needle) ||
      d.path.toLowerCase().includes(needle),
  );
  if (includes.length === 1) {
    return { node: includes[0].node, path: includes[0].path };
  }
  // Prefer shortest path among includes (closest to root / least nested)
  if (includes.length > 1) {
    includes.sort((a, b) => a.path.length - b.path.length);
    return { node: includes[0].node, path: includes[0].path };
  }
  return null;
}

function isRootFolderHint(raw: string | undefined | null): boolean {
  if (!raw?.trim()) return true;
  const cleaned = normalizeFolderHint(raw);
  if (!cleaned) return true;
  const lower = cleaned.toLowerCase();
  return (
    lower === "." ||
    lower === "root" ||
    lower === "racine" ||
    lower === "/" ||
    lower === "(tout le cloud)" ||
    lower === "tout le cloud" ||
    lower === "cloud"
  );
}

/**
 * Optional MEGA_AUDIO_FOLDER = path like "Audio" or "Murmure/Enregistrements".
 * Empty / absent / root aliases = whole cloud from storage root.
 * Unknown path falls back to whole cloud with a warning.
 */
function resolveAudioRoot(
  storage: Storage,
  opts?: { forceRoot?: boolean },
): {
  root: MutableFile;
  folderLabel: string;
  warning?: string;
} {
  if (opts?.forceRoot || isRootFolderHint(process.env.MEGA_AUDIO_FOLDER)) {
    return { root: storage.root, folderLabel: "/ (racine)" };
  }
  const raw = process.env.MEGA_AUDIO_FOLDER!.trim();
  const cleaned = normalizeFolderHint(raw);
  if (!cleaned) {
    return { root: storage.root, folderLabel: "/ (racine)" };
  }
  const parts = cleaned.split("/").map((p) => p.trim()).filter(Boolean);
  let cur: MutableFile = storage.root;
  let ok = true;
  for (const part of parts) {
    const next = findChildDir(cur, part);
    if (!next) {
      ok = false;
      break;
    }
    cur = next;
  }
  if (ok) {
    return { root: cur, folderLabel: parts.join("/") };
  }
  // Exact deep name of last segment
  const leaf = parts[parts.length - 1];
  const deep = findDirByNameDeep(storage.root, leaf);
  if (deep) {
    return {
      root: deep,
      folderLabel: deep.name ?? leaf,
      warning: `Chemin « ${cleaned} » introuvable ; dossier « ${deep.name} » utilisé à la place.`,
    };
  }
  // Fuzzy: substring / path includes (MEGA mobile often renames folders)
  const fuzzy = fuzzyFindDir(storage, cleaned) ?? fuzzyFindDir(storage, leaf);
  if (fuzzy) {
    return {
      root: fuzzy.node,
      folderLabel: fuzzy.path,
      warning: `Chemin « ${cleaned} » introuvable ; dossier proche « ${fuzzy.path} » utilisé.`,
    };
  }
  const tops = rootFolderNames(storage);
  const tip =
    tops.length > 0
      ? ` Dossiers à la racine MEGA : ${tops.join(", ")}.`
      : " Cloud MEGA vide ou sans dossiers.";
  return {
    root: storage.root,
    folderLabel: "/ (racine)",
    warning: `Dossier « ${cleaned} » introuvable — scan depuis la racine.${tip}`,
  };
}

export type MegaListScope = "root" | "folder";

export async function listMegaAudio(
  storage: Storage,
  limit = 250,
  opts?: { scope?: MegaListScope },
): Promise<{ folder: string; files: MegaAudioItem[]; warning?: string }> {
  // Default: racine / tout le cloud — MEGA_AUDIO_FOLDER not required.
  const forceRoot = (opts?.scope ?? "root") !== "folder";
  const { root, folderLabel, warning } = resolveAudioRoot(storage, { forceRoot });
  const files: MegaAudioItem[] = [];
  walkAudio(root, [], files, limit);
  // If a folder hint was forced and empty, widen to root once
  if (files.length === 0 && !forceRoot && process.env.MEGA_AUDIO_FOLDER?.trim()) {
    walkAudio(storage.root, [], files, limit);
    files.sort((a, b) => b.name.localeCompare(a.name, "fr"));
    return {
      folder: "/ (racine)",
      files,
      warning:
        warning ||
        `Aucun audio dans « ${normalizeFolderHint(process.env.MEGA_AUDIO_FOLDER)} » — scan depuis la racine.`,
    };
  }
  files.sort((a, b) => b.name.localeCompare(a.name, "fr"));
  return { folder: folderLabel, files, warning };
}

export async function downloadMegaAudio(
  storage: Storage,
  nodeId: string,
): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  // Allow any audio reachable from the default root scan (no folder navigation).
  const { files: allowed } = await listMegaAudio(storage, 250, { scope: "root" });
  const allowedIds = new Set(allowed.map((f) => f.nodeId));
  if (!allowedIds.has(nodeId)) {
    throw new Error("Ce fichier n’est pas un audio listé depuis la racine MEGA.");
  }

  let file = storage.files[nodeId];
  if (!file) {
    try {
      await storage.reload(true);
    } catch {
      // ignore
    }
    file = storage.files[nodeId];
  }
  if (!file || file.directory) {
    throw new Error("Fichier audio introuvable sur MEGA.");
  }
  const name = file.name ?? "audio.bin";
  if (!isAudioFileName(name)) {
    throw new Error("Ce fichier n’est pas un audio reconnu.");
  }
  const size = file.size ?? 0;
  if (size > 24 * 1024 * 1024) {
    throw new Error("Fichier trop volumineux (max ~24 Mo pour Whisper).");
  }
  const buffer = await file.downloadBuffer({});
  return { name, mimeType: mimeForAudioName(name), buffer };
}
