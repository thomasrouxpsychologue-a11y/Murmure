"use client";

import { useCallback, useEffect, useState } from "react";
import type { DiaryEntry } from "../lib/types";
import {
  clearMegaLocalCreds,
  getMegaLocalCreds,
  saveMegaLocalCreds,
  type MegaLocalCreds,
} from "../lib/storage";

type MegaAudioItem = {
  nodeId: string;
  name: string;
  path: string;
  size: number;
  mimeType: string;
};

type MegaConn =
  | { state: "idle" | "checking" }
  | {
      state: "ready" | "fail" | "missing";
      code?: string;
      message: string;
      emailHint?: string | null;
    };

type Props = {
  entries: DiaryEntry[];
  /** Server Secrets present (fallback). */
  megaConfigured: boolean;
  mode?: "audio" | "full";
  onRestored: (entries: DiaryEntry[]) => Promise<void>;
  onImportAudio: (blob: Blob, meta: { source: "mega"; fileName: string }) => Promise<void>;
  onMegaSession?: (ready: boolean) => void;
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} Ko`;
  return `${(n / (1024 * 1024)).toFixed(1)} Mo`;
}

function megaHeaders(creds: MegaLocalCreds | null): HeadersInit {
  if (!creds?.email || !creds.password) return {};
  return {
    "x-murmure-mega-email": creds.email,
    "x-murmure-mega-password": creds.password,
  };
}

export function MegaPanel({
  entries,
  megaConfigured,
  mode = "full",
  onRestored,
  onImportAudio,
  onMegaSession,
}: Props) {
  const [busy, setBusy] = useState<"backup" | "restore" | "list" | "save" | string | null>(
    null,
  );
  const [msg, setMsg] = useState<string | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [audios, setAudios] = useState<MegaAudioItem[]>([]);
  const [conn, setConn] = useState<MegaConn>({ state: "idle" });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [saved, setSaved] = useState(false);
  const [showPass, setShowPass] = useState(false);

  useEffect(() => {
    void getMegaLocalCreds().then((c) => {
      if (!c) return;
      setEmail(c.email);
      setPassword(c.password);
      setSaved(true);
    });
  }, []);

  const currentCreds = (): MegaLocalCreds | null => {
    const e = email.trim();
    if (!e || !password) return null;
    return { email: e, password };
  };

  const saveSettings = async () => {
    setBusy("save");
    setMsg(null);
    try {
      const e = email.trim();
      if (!e || !password) {
        throw new Error("Indiquez l’e-mail et le mot de passe MEGA.");
      }
      await saveMegaLocalCreds({ email: e, password });
      setSaved(true);
      setMsg("Identifiants MEGA enregistrés sur cet appareil.");
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Enregistrement impossible.");
    } finally {
      setBusy(null);
    }
  };

  const clearSettings = async () => {
    setBusy("save");
    try {
      await clearMegaLocalCreds();
      setPassword("");
      setSaved(false);
      setConn({ state: "missing", message: "Identifiants effacés sur cet appareil." });
      setAudios([]);
      setFolder(null);
      onMegaSession?.(false);
      setMsg("Identifiants MEGA effacés.");
    } finally {
      setBusy(null);
    }
  };

  const loadAudios = useCallback(async () => {
    const creds = currentCreds();
    if (!creds && !megaConfigured) {
      setConn({
        state: "missing",
        message:
          "Entrez votre e-mail et mot de passe MEGA ci-dessous, puis Enregistrer.",
      });
      return;
    }
    if (creds) {
      await saveMegaLocalCreds(creds);
      setSaved(true);
    }

    setBusy("list");
    setMsg(null);
    setConn({ state: "checking" });
    setAudios([]);
    setFolder(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 28_000);
    try {
      const res = await fetch("/api/mega/audio?from=root", {
        cache: "no-store",
        signal: controller.signal,
        headers: megaHeaders(creds),
      });
      const data = (await res.json()) as {
        error?: string;
        folder?: string;
        files?: MegaAudioItem[];
        warning?: string | null;
      };
      if (!res.ok) {
        throw new Error(data.error || "Liste MEGA impossible");
      }
      setConn({
        state: "ready",
        message: "Session MEGA ouverte.",
        emailHint: creds ? creds.email : null,
      });
      onMegaSession?.(true);
      setFolder(data.folder ?? "/ (racine)");
      setAudios(data.files ?? []);
      if (data.warning) {
        setMsg(data.warning);
      } else if ((data.files?.length ?? 0) === 0) {
        setMsg(
          "Session MEGA OK, mais aucun audio à la racine. Déposez un fichier dans l’app MEGA, puis rechargez.",
        );
      } else {
        setMsg(
          `${data.files!.length} audio(s) depuis la racine — tapez Importer à côté d’un fichier.`,
        );
      }
    } catch (err) {
      const aborted =
        (err instanceof DOMException && err.name === "AbortError") ||
        (err instanceof Error && err.name === "AbortError");
      const text = aborted
        ? "Login MEGA trop long. Vérifiez le mot de passe ou désactivez la 2FA MEGA, puis réessayez."
        : err instanceof Error
          ? err.message
          : "Erreur MEGA.";
      setMsg(text);
      setAudios([]);
      setFolder(null);
      setConn({
        state: creds || megaConfigured ? "fail" : "missing",
        message: text,
      });
      onMegaSession?.(false);
    } finally {
      window.clearTimeout(timer);
      setBusy(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- currentCreds reads email/password state
  }, [email, password, megaConfigured, onMegaSession]);

  useEffect(() => {
    // Auto-try only if we already have saved device creds or server secrets
    void getMegaLocalCreds().then((c) => {
      if (c || megaConfigured) void loadAudios();
      else
        setConn({
          state: "missing",
          message: "Renseignez vos identifiants MEGA pour vous connecter.",
        });
    });
  }, [loadAudios, megaConfigured]);

  async function importAudio(item: MegaAudioItem) {
    setBusy(item.nodeId);
    setMsg(null);
    try {
      const res = await fetch(`/api/mega/audio/file?id=${encodeURIComponent(item.nodeId)}`, {
        headers: megaHeaders(currentCreds()),
      });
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
        headers: {
          "Content-Type": "application/json",
          ...megaHeaders(currentCreds()),
        },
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
      const res = await fetch("/api/mega/restore", {
        method: "POST",
        headers: megaHeaders(currentCreds()),
      });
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

  let statusText: string;
  if (conn.state === "checking") {
    statusText = "Statut MEGA : vérification du login…";
  } else if (conn.state === "ready") {
    statusText = folder
      ? `Statut MEGA : connecté · dossier scanné « ${folder} »`
      : "Statut MEGA : connecté";
  } else if (conn.state === "missing" || conn.state === "idle") {
    statusText = "Statut MEGA : identifiants à renseigner dans Paramètres";
  } else {
    statusText = "Statut MEGA : login échoué";
  }

  return (
    <section className="mega-panel" aria-labelledby="mega-title">
      <h2 id="mega-title" className="mega-title">
        Depuis MEGA
      </h2>
      <p className="mega-lede">
        Entrez le même e-mail et mot de passe que dans l’app MEGA. Ils sont
        enregistrés <strong>sur cet appareil</strong> uniquement — pas dans le
        chat.
      </p>

      <div className="mega-settings" aria-labelledby="mega-settings-title">
        <h3 id="mega-settings-title" className="mega-subtitle">
          Paramètres MEGA
        </h3>
        <label className="mega-field">
          <span>E-mail MEGA</span>
          <input
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setSaved(false);
            }}
            placeholder="vous@example.com"
          />
        </label>
        <label className="mega-field">
          <span>Mot de passe MEGA</span>
          <input
            type={showPass ? "text" : "password"}
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setSaved(false);
            }}
            placeholder="Mot de passe du compte MEGA"
          />
        </label>
        <label className="mega-check">
          <input
            type="checkbox"
            checked={showPass}
            onChange={(e) => setShowPass(e.target.checked)}
          />
          Afficher le mot de passe
        </label>
        <div className="mega-actions mega-settings-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={busy !== null}
            onClick={() => void saveSettings()}
          >
            {busy === "save" ? "Enregistrement…" : "Enregistrer"}
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={busy !== null || (!saved && !password)}
            onClick={() => void clearSettings()}
          >
            Effacer
          </button>
        </div>
        <p className="mega-settings-hint">
          {saved
            ? "Identifiants enregistrés sur cet appareil."
            : "Astuce : si MEGA a une 2FA, désactivez-la pour ce compte — Murmure ne peut pas saisir le code."}
        </p>
      </div>

      <p className="mega-status" role="status">
        {statusText}
      </p>

      {conn.state === "fail" ? (
        <div className="mega-help" role="alert">
          <p className="mega-help-msg">{conn.message}</p>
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
