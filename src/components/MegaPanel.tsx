"use client";

import { useCallback, useEffect, useState } from "react";
import type { DiaryEntry } from "../lib/types";

type MegaAudioItem = {
  nodeId: string;
  name: string;
  path: string;
  size: number;
  mimeType: string;
};

type Props = {
  entries: DiaryEntry[];
  megaReady: boolean;
  onRestored: (entries: DiaryEntry[]) => Promise<void>;
  onImportAudio: (blob: Blob, meta: { source: "mega"; fileName: string }) => Promise<void>;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} Ko`;
  return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
}

export function MegaPanel({ entries, megaReady, onRestored, onImportAudio }: Props) {
  const [busy, setBusy] = useState<"backup" | "restore" | "list" | string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [audios, setAudios] = useState<MegaAudioItem[]>([]);

  const loadAudios = useCallback(async () => {
    if (!megaReady) return;
    setBusy("list");
    setMsg(null);
    try {
      const res = await fetch("/api/mega/audio");
      const data = (await res.json()) as {
        error?: string;
        folder?: string;
        files?: MegaAudioItem[];
        warning?: string | null;
      };
      if (!res.ok) throw new Error(data.error || "Liste MEGA impossible");
      setFolder(data.folder ?? null);
      setAudios(data.files ?? []);
      if (data.warning) {
        setMsg(data.warning);
      } else if ((data.files?.length ?? 0) === 0) {
        setMsg("Aucun fichier audio trouvé sur MEGA dans le dossier configuré.");
      } else {
        setMsg(`${data.files!.length} audio(s) trouvé(s).`);
      }
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Erreur MEGA.");
      setAudios([]);
    } finally {
      setBusy(null);
    }
  }, [megaReady]);

  useEffect(() => {
    void loadAudios();
  }, [loadAudios]);

  async function importAudio(item: MegaAudioItem) {
    setBusy(item.nodeId);
    setMsg(null);
    try {
      const res = await fetch(`/api/mega/audio/file?id=${encodeURIComponent(item.nodeId)}`);
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || "Téléchargement impossible");
      }
      const blob = await res.blob();
      await onImportAudio(blob, { source: "mega", fileName: item.name });
      setMsg(`Importé : ${item.name}`);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Erreur d’import.");
    } finally {
      setBusy(null);
    }
  }

  async function backup() {
    setBusy("backup");
    setMsg(null);
    try {
      const res = await fetch("/api/mega/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries }),
      });
      const data = (await res.json()) as { error?: string; message?: string };
      if (!res.ok) throw new Error(data.error || "Sauvegarde impossible");
      setMsg(data.message || "Sauvegarde MEGA réussie.");
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Erreur MEGA.");
    } finally {
      setBusy(null);
    }
  }

  async function restore() {
    if (
      !window.confirm(
        "Restaurer remplace toutes les notes locales par la dernière sauvegarde MEGA. Continuer ?",
      )
    ) {
      return;
    }
    setBusy("restore");
    setMsg(null);
    try {
      const res = await fetch("/api/mega/restore", { method: "POST" });
      const data = (await res.json()) as {
        error?: string;
        message?: string;
        entries?: DiaryEntry[];
      };
      if (!res.ok) throw new Error(data.error || "Restauration impossible");
      if (!Array.isArray(data.entries)) throw new Error("Sauvegarde vide.");
      await onRestored(data.entries);
      setMsg(data.message || "Journal restauré depuis MEGA.");
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Erreur MEGA.");
    } finally {
      setBusy(null);
    }
  }

  function downloadLocal() {
    const payload = {
      format: "murmure-backup-v1",
      exportedAt: new Date().toISOString(),
      entries,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `murmure-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setMsg("Fichier JSON téléchargé — vous pouvez le déposer sur MEGA manuellement.");
  }

  return (
    <section className="mega-panel" aria-labelledby="mega-title">
      <h2 id="mega-title" className="mega-title">
        MEGA — vos audios
      </h2>
      <p className="mega-lede">
        Importez un enregistrement depuis{" "}
        <a href="https://mega.nz" target="_blank" rel="noreferrer">
          mega.nz
        </a>{" "}
        pour le transcrire dans Murmure. Optionnel : limitez le scan avec le secret{" "}
        <code>MEGA_AUDIO_FOLDER</code> (ex. <code>Audio</code>).
      </p>

      <p className="mega-status" role="status">
        {megaReady
          ? folder
            ? `Dossier scanné : ${folder}`
            : "Compte MEGA connecté via Secrets Cursor."
          : "Ajoutez MEGA_EMAIL et MEGA_PASSWORD dans les Secrets Cursor (ne les collez pas ici)."}
      </p>

      <div className="mega-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={!megaReady || busy !== null}
          onClick={() => void loadAudios()}
        >
          {busy === "list" ? "Chargement…" : "Actualiser la liste"}
        </button>
      </div>

      {audios.length > 0 ? (
        <ul className="mega-audio-list">
          {audios.map((item) => (
            <li key={item.nodeId} className="mega-audio-item">
              <div className="mega-audio-meta">
                <p className="mega-audio-name">{item.name}</p>
                <p className="mega-audio-path">
                  {item.path}
                  {item.size > 0 ? ` · ${formatBytes(item.size)}` : ""}
                </p>
              </div>
              <button
                type="button"
                className="btn-ghost mega-import-btn"
                disabled={busy !== null}
                onClick={() => void importAudio(item)}
              >
                {busy === item.nodeId ? "Import…" : "Importer"}
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <h3 className="mega-subtitle">Sauvegarde du journal</h3>
      <div className="mega-actions">
        <button
          type="button"
          className="btn-ghost"
          disabled={!megaReady || busy !== null}
          onClick={() => void backup()}
        >
          {busy === "backup" ? "Envoi…" : "Sauvegarder le journal JSON"}
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={!megaReady || busy !== null}
          onClick={() => void restore()}
        >
          {busy === "restore" ? "Restauration…" : "Restaurer le journal JSON"}
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={busy !== null || entries.length === 0}
          onClick={downloadLocal}
        >
          Télécharger un JSON
        </button>
      </div>

      {msg ? <p className="status-line">{msg}</p> : null}
    </section>
  );
}
