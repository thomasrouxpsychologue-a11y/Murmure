"use client";

import { useCallback, useEffect, useState } from "react";
import {
  disconnectPlaudAccount,
  plaudConnectHref,
  readPlaudFiles,
  readPlaudStatus,
} from "../lib/plaud-client";
import type { PlaudRecording } from "../lib/plaud-parse";

type Props = {
  surface: "mobile" | "ipad" | "desktop";
  disabled: boolean;
  onProcess: (files: { id: string; name: string }[]) => void;
};

function when(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Paris" }).format(date);
}

function length(sec: number | null): string {
  if (sec == null || !(sec > 0)) return "";
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h) return `${h} h ${String(m).padStart(2, "0")}`;
  return `${Math.max(1, m)} min`;
}

export function PlaudCloudPanel({ surface, disabled, onProcess }: Props) {
  const [connected, setConnected] = useState<boolean | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [files, setFiles] = useState<PlaudRecording[]>([]);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [note, setNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (withFiles: boolean) => {
    setLoading(true);
    try {
      const status = withFiles ? await readPlaudFiles() : await readPlaudStatus();
      setConnected(status.connected);
      setAccount(status.account ?? null);
      if (status.files) setFiles(status.files);
      if (!status.connected) {
        setFiles([]);
        setChosen(new Set());
      }
      setNote(null);
    } catch (err) {
      setNote(err instanceof Error ? err.message : "Plaud indisponible.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const flag = params.get("plaud");
    if (flag === "ok") setNote("Compte Plaud connecté. Choisissez les enregistrements à traiter.");
    else if (flag === "refuse") setNote("Connexion Plaud annulée.");
    else if (flag === "erreur") setNote(params.get("detail") || "Connexion Plaud impossible.");
    if (flag) {
      params.delete("plaud");
      params.delete("detail");
      const next = `${window.location.pathname}${params.toString() ? `?${params}` : ""}`;
      window.history.replaceState(null, "", next);
    }
    void load(flag === "ok");
  }, [load]);

  useEffect(() => {
    if (connected) void load(true);
  }, [connected, load]);

  const toggle = (id: string) => {
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selected = files.filter((file) => chosen.has(file.id));

  return (
    <section className="plaud-cloud" aria-label="Enregistrements Plaud">
      <p className="drop-title">Depuis le compte Plaud</p>
      <p className="drop-hint">
        Connectez Plaud, puis choisissez les enregistrements à traiter. Rien n’est importé tant que vous n’avez pas validé la sélection. L’import manuel d’un fichier reste disponible.
      </p>
      {connected ? (
        <>
          <p className="plaud-cloud-account">
            {account ? `Compte Plaud : ${account}` : "Compte Plaud connecté"}
            {" · "}
            <button type="button" className="linkish" disabled={disabled || loading} onClick={() => void disconnectPlaudAccount().then(() => load(false))}>
              Déconnecter
            </button>
          </p>
          {loading && !files.length ? <p className="status-line">Lecture des enregistrements Plaud…</p> : null}
          {!loading && !files.length ? <p className="status-line">Aucun enregistrement Plaud récent. Vérifiez que la synchronisation cloud Plaud est active.</p> : null}
          {files.length ? (
            <ul className="plaud-cloud-list">
              {files.map((file) => (
                <li key={file.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={chosen.has(file.id)}
                      disabled={disabled}
                      onChange={() => toggle(file.id)}
                    />
                    <span>
                      <strong>{file.name}</strong>
                      <small>
                        {[when(file.createdAt), length(file.durationSec)].filter(Boolean).join(" · ")}
                      </small>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="cta-row">
            <button
              type="button"
              className="solid-btn"
              disabled={disabled || !selected.length}
              onClick={() => onProcess(selected.map((file) => ({ id: file.id, name: file.name })))}
            >
              {selected.length ? `Traiter la sélection (${selected.length})` : "Choisissez des enregistrements"}
            </button>
            <button type="button" className="ghost-btn" disabled={disabled || loading} onClick={() => void load(true)}>
              Actualiser
            </button>
          </div>
        </>
      ) : (
        <div className="cta-row">
          <a className={`solid-btn${disabled ? " is-disabled" : ""}`} href={disabled ? undefined : plaudConnectHref(`/${surface}`)} aria-disabled={disabled}>
            Connecter Plaud
          </a>
        </div>
      )}
      {note ? (
        <p className="status-line" role="status">
          {note}
        </p>
      ) : null}
    </section>
  );
}
