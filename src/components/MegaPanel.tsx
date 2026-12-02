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

type MegaConn =
  | { state: "checking" }
  | {
      state: "ready" | "fail" | "missing";
      code?: string;
      message: string;
      emailHint?: string | null;
      secretsUrl?: string;
    };

type Props = {
  entries: DiaryEntry[];
  /** Secrets present on the host (not proof of login). */
  megaConfigured: boolean;
  /** audio = liste MEGA only (écran Importer); full = + sauvegarde journal */
  mode?: "audio" | "full";
  onRestored: (entries: DiaryEntry[]) => Promise<void>;
  onImportAudio: (blob: Blob, meta: { source: "mega"; fileName: string }) => Promise<void>;
  /** Notify shell when a real login probe succeeds/fails. */
  onMegaSession?: (ready: boolean) => void;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} Ko`;
  return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
}

const DEFAULT_SECRETS_URL = "https://cursor.com/dashboard";

export function MegaPanel({
  entries,
  megaConfigured,
  mode = "full",
  onRestored,
  onImportAudio,
  onMegaSession,
}: Props) {
  const [busy, setBusy] = useState<"backup" | "restore" | "list" | string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [audios, setAudios] = useState<MegaAudioItem[]>([]);
  const [conn, setConn] = useState<MegaConn>({ state: "checking" });

  const probeSession = useCallback(async (): Promise<boolean> => {
    setConn({ state: "checking" });
    try {
      const res = await fetch("/api/mega/status", { cache: "no-store" });
      const data = (await res.json()) as {
        megaReady?: boolean;
        ready?: boolean;
        code?: string;
        message?: string;
        error?: string | null;
        emailHint?: string | null;
        secretsUrl?: string;
        megaConfigured?: boolean;
      };
      const ready = Boolean(data.megaReady ?? data.ready);
      if (ready) {
        setConn({
          state: "ready",
          code: data.code,
          message: data.message || "Session MEGA ouverte.",
          emailHint: data.emailHint,
          secretsUrl: data.secretsUrl || DEFAULT_SECRETS_URL,
        });
        onMegaSession?.(true);
        return true;
      }
      const configured = data.megaConfigured ?? megaConfigured;
      setConn({
        state: configured ? "fail" : "missing",
        code: data.code,
        message:
          data.error ||
          data.message ||
          "Login MEGA refusé. Vérifiez les secrets Cursor.",
        emailHint: data.emailHint,
        secretsUrl: data.secretsUrl || DEFAULT_SECRETS_URL,
      });
      onMegaSession?.(false);
      return false;
    } catch {
      setConn({
        state: megaConfigured ? "fail" : "missing",
        message: "Impossible de vérifier la session MEGA.",
        secretsUrl: DEFAULT_SECRETS_URL,
      });
      onMegaSession?.(false);
      return false;
    }
  }, [megaConfigured, onMegaSession]);

  const loadAudios = useCallback(async () => {
    setBusy("list");
    setMsg(null);
    try {
      const ok = await probeSession();
      if (!ok) {
        setAudios([]);
        setFolder(null);
        return;
      }
      // from=root : liste depuis la racine — pas de navigation dossier, MEGA_AUDIO_FOLDER non requis.
      const res = await fetch("/api/mega/audio?from=root", { cache: "no-store" });
      const data = (await res.json()) as {
        error?: string;
        folder?: string;
        files?: MegaAudioItem[];
        warning?: string | null;
      };
      if (!res.ok) {
        throw new Error(data.error || "Liste MEGA impossible");
      }
      setFolder(data.folder ?? "/ (racine)");
      setAudios(data.files ?? []);
      if (data.warning) {
        setMsg(data.warning);
      } else if ((data.files?.length ?? 0) === 0) {
        setMsg(
          "Session MEGA OK, mais aucun fichier audio trouvé depuis la racine. Déposez un audio dans l’app MEGA (téléphone), puis rechargez.",
        );
      } else {
        setMsg(
          `${data.files!.length} audio(s) depuis la racine — tapez Importer à côté d’un fichier.`,
        );
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : "Erreur MEGA.";
      setMsg(text);
      setAudios([]);
      // Login-ish failures → demote status
      if (/Login MEGA|Secrets Cursor|2FA|refus/i.test(text)) {
        setConn({
          state: "fail",
          message: text,
          secretsUrl: DEFAULT_SECRETS_URL,
        });
        onMegaSession?.(false);
      }
    } finally {
      setBusy(null);
    }
  }, [onMegaSession, probeSession]);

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

  const sessionOk = conn.state === "ready";
  const secretsUrl =
    conn.state === "checking" ? DEFAULT_SECRETS_URL : conn.secretsUrl || DEFAULT_SECRETS_URL;

  let statusText: string;
  if (conn.state === "checking") {
    statusText = "Statut MEGA : vérification du login…";
  } else if (conn.state === "ready") {
    statusText = folder
      ? `Statut MEGA : connecté · dossier scanné « ${folder} »${
          conn.emailHint ? ` · ${conn.emailHint}` : ""
        }`
      : `Statut MEGA : connecté${conn.emailHint ? ` · ${conn.emailHint}` : ""}`;
  } else if (conn.state === "missing") {
    statusText =
      "Statut MEGA : secrets manquants (MEGA_EMAIL / MEGA_PASSWORD) — pas de session.";
  } else {
    statusText = `Statut MEGA : login échoué${
      conn.emailHint ? ` (secret e-mail ${conn.emailHint})` : ""
    } — secrets présents mais session refusée.`;
  }

  return (
    <section className="mega-panel" aria-labelledby="mega-title">
      <h2 id="mega-title" className="mega-title">
        Depuis MEGA
      </h2>
      <p className="mega-lede">
        Liste les audios depuis la <strong>racine</strong> de votre cloud MEGA
        (API serveur) — sans ouvrir le site MEGA, sans naviguer dans un dossier.
        Déposez un fichier dans l’app MEGA sur téléphone, puis « Charger mes
        audios MEGA ».
      </p>

      <p className="mega-status" role="status">
        {statusText}
      </p>

      {conn.state === "fail" || conn.state === "missing" ? (
        <div className="mega-help" role="alert">
          <p className="mega-help-msg">{conn.message}</p>
          <p className="mega-help-steps">
            Pour que Murmure se connecte (sans ouvrir le site MEGA ici) :
            <br />
            1. Dans l’<strong>app MEGA</strong> sur téléphone, vérifiez que vous
            vous connectez bien avec le même e-mail
            {conn.emailHint ? ` (${conn.emailHint})` : ""}.
            <br />
            2. Ouvrez{" "}
            <a href={secretsUrl} target="_blank" rel="noreferrer">
              Secrets Cursor
            </a>{" "}
            → mettez à jour <code>MEGA_EMAIL</code> et <code>MEGA_PASSWORD</code>{" "}
            (le même mot de passe que l’app MEGA —{" "}
            <strong>ne le collez pas dans le chat</strong>).
            <br />
            3. Si MEGA demande un code <strong>2FA</strong>, Murmure ne peut pas
            le saisir : désactivez la 2FA sur ce compte (Réglages MEGA) ou créez
            un compte MEGA sans 2FA pour Murmure.
            <br />
            4. Revenez ici → « Charger mes audios MEGA (racine) ».
          </p>
        </div>
      ) : null}

      <div className="mega-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={busy !== null}
          onClick={() => void loadAudios()}
        >
          {busy === "list" || conn.state === "checking"
            ? "Scan racine MEGA…"
            : "Charger mes audios MEGA (racine)"}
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
              disabled={!sessionOk || busy !== null}
              onClick={() => void backup()}
            >
              {busy === "backup" ? "Envoi…" : "Sauvegarder le journal JSON"}
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={!sessionOk || busy !== null}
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
