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

export function hasMegaCredentials(): boolean {
  return Boolean(process.env.MEGA_EMAIL?.trim() && process.env.MEGA_PASSWORD?.trim());
}

export async function openMegaStorage(): Promise<Storage> {
  const email = process.env.MEGA_EMAIL?.trim();
  const password = process.env.MEGA_PASSWORD?.trim();
  if (!email || !password) {
    throw new Error("MEGA credentials missing");
  }
  const storage = new Storage({
    email,
    password,
    keepalive: false,
  });
  await storage.ready;
  return storage;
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

/** Optional MEGA_AUDIO_FOLDER = path like "Audio" or "Murmure/Enregistrements". Empty = whole cloud. */
function resolveAudioRoot(storage: Storage): MutableFile {
  const raw = process.env.MEGA_AUDIO_FOLDER?.trim();
  if (!raw) return storage.root;
  const parts = raw.split("/").map((p) => p.trim()).filter(Boolean);
  let cur: MutableFile = storage.root;
  for (const part of parts) {
    const next = cur.children?.find((c) => c.directory && c.name === part);
    if (!next) {
      throw new Error(`Dossier MEGA introuvable : ${raw}`);
    }
    cur = next;
  }
  return cur;
}

export async function listMegaAudio(
  storage: Storage,
  limit = 150,
): Promise<{ folder: string; files: MegaAudioItem[] }> {
  const root = resolveAudioRoot(storage);
  const folderLabel = process.env.MEGA_AUDIO_FOLDER?.trim() || "/ (tout le cloud)";
  const files: MegaAudioItem[] = [];
  walkAudio(root, [], files, limit);
  files.sort((a, b) => b.name.localeCompare(a.name, "fr"));
  return { folder: folderLabel, files };
}

export async function downloadMegaAudio(
  storage: Storage,
  nodeId: string,
): Promise<{ name: string; mimeType: string; buffer: Buffer }> {
  const file = storage.files[nodeId];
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
