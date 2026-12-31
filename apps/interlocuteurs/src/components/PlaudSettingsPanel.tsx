"use client";

import { useCallback, useEffect, useState } from "react";
import { disconnectPlaudAccount, plaudConnectHref, readPlaudStatus } from "../lib/plaud-client";

export function PlaudSettingsPanel() {
  const [connected, setConnected] = useState<boolean | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const status = await readPlaudStatus();
      setConnected(status.connected);
      setAccount(status.account ?? null);
    } catch (err) {
      setConnected(false);
      setNote(err instanceof Error ? err.message : "Plaud indisponible.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const flag = params.get("plaud");
    if (flag === "ok") setNote("Compte Plaud connecté.");
    else if (flag === "refuse") setNote("Connexion Plaud annulée.");
    else if (flag === "erreur") setNote(params.get("detail") || "Connexion Plaud impossible.");
    if (flag) {
      params.delete("plaud");
      params.delete("detail");
      const next = `${window.location.pathname}${params.toString() ? `?${params}` : ""}`;
      window.history.replaceState(null, "", next);
    }
    void load();
  }, [load]);

  return (
    <section className="settings-card" aria-label="Compte Plaud">
      <p className="drop-title">Compte Plaud</p>
      <p className="drop-hint">
        Reliez votre compte Plaud pour retrouver vos enregistrements dans Interlocuteurs. La connexion officielle s’ouvre ; aucun mot de passe n’est saisi ici.
      </p>
      <p className="drop-hint">
        La synchronisation cloud Plaud (Cloud Sync) doit être activée pour que les enregistrements apparaissent.
      </p>
      {connected === true ? (
        <p className="plaud-cloud-account">
          {account ? `Compte Plaud : ${account}` : "Compte Plaud connecté"}
          {" · "}
          <button
            type="button"
            className="linkish"
            disabled={loading}
            onClick={() => void disconnectPlaudAccount().then(() => load())}
          >
            Déconnecter
          </button>
        </p>
      ) : connected === false ? (
        <div className="cta-row">
          <a className="solid-btn" href={plaudConnectHref("/parametres")}>
            Connecter Plaud
          </a>
        </div>
      ) : (
        <p className="status-line">Lecture du compte Plaud…</p>
      )}
      {note ? (
        <p className="status-line" role="status">
          {note}
        </p>
      ) : null}
    </section>
  );
}
