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
  /** audio = liste MEGA only (écran Importer); full = + sauvegarde journal */
  mode?: "audio" | "full";
  onRestored: (entries: DiaryEntry[]) => Promise<void>;
  onImportAudio: (blob: Blob, meta: { source: "mega"; fileName: string }) => Promise<void>;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} Ko`;
  return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
}

export function MegaPanel({
  entries,
  megaReady,
  mode = "full",
  onRestored,
  onImportAudio,
}: Props) {
  const [busy, setBusy] = useState<"backup" | "restore" | "list" | string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [audios, setAudios] = useState<MegaAudioItem[]>([]);

  const loadAudios = useCallback(async () => {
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
      if (!res.ok) {
        throw new Error(data.error || "Liste MEGA impossible");
      }
      setFolder(data.folder ?? null);
      setAudios(data.files ?? []);
      if (data.warning) {
        setMsg(data.warning);
      } else if ((data.files?.length ?? 0) === 0) {
        setMsg(
          "MEGA connecté, mais aucun audio trouvé. Vérifiez MEGA_AUDIO_FOLDER (ex. le nom exact du dossier sur MEGA) ou laissez-le vide pour tout scanner.",
        );
      } else {
        setMsg(`${data.files!.length} audio(s) trouvé(s) — tapez Importer à côté d’un fichier.`);
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : "Erreur MEGA.";
      setMsg(
        !megaReady
          ? "MEGA non prêt : ajoutez MEGA_EMAIL et MEGA_PASSWORD dans Secrets Cursor (pas dans le chat)."
          : text,
      );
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
      setMsg(`Importé puis transcription lancée : ${item.name}`);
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
    setMsg("Fichier JSON téléchargé.");
  }

  return (
    <section className="mega-panel" aria-labelledby="mega-title">
      <h2 id="mega-title" className="mega-title">
        Depuis MEGA
      </h2>
      <p className="mega-lede">
        Les audios apparaissent ici via l’API serveur (Secrets Cursor) — sans
        ouvrir le site MEGA dans le navigateur. Déposez vos fichiers dans l’app
        MEGA sur téléphone, puis appuyez sur « Charger mes audios MEGA ».
      </p>

      <p className="mega-status" role="status">
        {megaReady
          ? folder
            ? `Statut MEGA : connecté · dossier scanné « ${folder} »`
            : "Statut MEGA : connecté — appuyez sur « Charger mes audios MEGA »"
          : "Statut MEGA : non connecté (secrets MEGA_EMAIL / MEGA_PASSWORD manquants côté app)"}
      </p>

      <div className="mega-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={busy !== null}
          onClick={() => void loadAudios()}
        >
          {busy === "list" ? "Chargement MEGA…" : "Charger mes audios MEGA"}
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

      {mode === "full" ? (
        <>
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
        </>
      ) : null}

      {msg ? (
        <p className="status-line" role="status">
          {msg}
        </p>
      ) : null}
    </section>
  );
}
