"use client";

import { useState } from "react";
import type { DiaryEntry } from "../lib/types";

type Props = {
  entries: DiaryEntry[];
  megaReady: boolean;
  onRestored: (entries: DiaryEntry[]) => Promise<void>;
};

export function MegaPanel({ entries, megaReady, onRestored }: Props) {
  const [busy, setBusy] = useState<"backup" | "restore" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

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
        MEGA
      </h2>
      <p className="mega-lede">
        Sauvegardez votre journal chiffré sur{" "}
        <a href="https://mega.nz" target="_blank" rel="noreferrer">
          mega.nz
        </a>{" "}
        (dossier <strong>Murmure</strong>).
      </p>

      <p className="mega-status" role="status">
        {megaReady
          ? "Compte MEGA connecté via Secrets Cursor."
          : "Ajoutez MEGA_EMAIL et MEGA_PASSWORD dans les Secrets Cursor (ne les collez pas ici)."}
      </p>

      <div className="mega-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={!megaReady || busy !== null}
          onClick={() => void backup()}
        >
          {busy === "backup" ? "Envoi…" : "Sauvegarder sur MEGA"}
        </button>
        <button
          type="button"
          className="btn-ghost"
          disabled={!megaReady || busy !== null}
          onClick={() => void restore()}
        >
          {busy === "restore" ? "Restauration…" : "Restaurer depuis MEGA"}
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
