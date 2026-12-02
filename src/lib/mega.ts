import { Storage, type MutableFile } from "megajs";
import type { DiaryEntry } from "./types";

export const MEGA_FOLDER = "Murmure";
export const BACKUP_PREFIX = "murmure-backup-";

export type MurmureBackup = {
  format: "murmure-backup-v1";
  exportedAt: string;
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

async function ensureMurmureFolder(storage: Storage): Promise<MutableFile> {
  const existing = storage.root.children?.find(
    (c) => c.directory && c.name === MEGA_FOLDER,
  );
  if (existing) return existing;
  return storage.mkdir(MEGA_FOLDER);
}

function backupFileName(date = new Date()): string {
  const stamp = date.toISOString().replace(/[:.]/g, "-");
  return `${BACKUP_PREFIX}${stamp}.json`;
}

export function buildBackup(entries: DiaryEntry[]): MurmureBackup {
  return {
    format: "murmure-backup-v1",
    exportedAt: new Date().toISOString(),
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
  return {
    format: "murmure-backup-v1",
    exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : new Date().toISOString(),
    entries: data.entries as DiaryEntry[],
  };
}

export async function uploadBackup(
  storage: Storage,
  backup: MurmureBackup,
): Promise<{ name: string; bytes: number }> {
  const folder = await ensureMurmureFolder(storage);
  const name = backupFileName();
  const buffer = Buffer.from(JSON.stringify(backup, null, 2), "utf8");
  await new Promise<void>((resolve, reject) => {
    const stream = folder.upload({ name, size: buffer.length }, buffer);
    stream.on("complete", () => resolve());
    stream.on("error", (err: Error) => reject(err));
  });
  return { name, bytes: buffer.length };
}

export async function downloadLatestBackup(
  storage: Storage,
): Promise<{ name: string; backup: MurmureBackup }> {
  const folder = storage.root.children?.find(
    (c) => c.directory && c.name === MEGA_FOLDER,
  );
  if (!folder?.children?.length) {
    throw new Error("Aucun dossier Murmure / aucune sauvegarde sur MEGA.");
  }
  const files = folder.children
    .filter((c) => !c.directory && c.name?.startsWith(BACKUP_PREFIX) && c.name.endsWith(".json"))
    .sort((a, b) => (b.name ?? "").localeCompare(a.name ?? ""));
  const latest = files[0];
  if (!latest) {
    throw new Error("Aucune sauvegarde Murmure trouvée sur MEGA.");
  }
  const buf = await latest.downloadBuffer({});
  const text = buf.toString("utf8");
  const backup = parseBackup(JSON.parse(text));
  return { name: latest.name ?? "backup.json", backup };
}

export async function closeMega(storage: Storage): Promise<void> {
  try {
    await storage.close();
  } catch {
    // ignore close errors
  }
}
