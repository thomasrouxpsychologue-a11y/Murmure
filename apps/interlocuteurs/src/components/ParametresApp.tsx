"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { PlaudSettingsPanel } from "./PlaudSettingsPanel";

const FROM_KEY = "interlocuteurs-settings-from";
const SURFACES = new Set(["mobile", "ipad", "desktop"]);

function backHref(from: string | null): string {
  if (from && SURFACES.has(from)) return `/${from}`;
  return "/";
}

function backLabel(from: string | null): string {
  if (from === "mobile") return "Téléphone";
  if (from === "ipad") return "iPad";
  if (from === "desktop") return "Ordinateur";
  return "Accueil";
}

export function ParametresApp() {
  const [from, setFrom] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("from");
    if (raw && SURFACES.has(raw)) {
      sessionStorage.setItem(FROM_KEY, raw);
      setFrom(raw);
      return;
    }
    const kept = sessionStorage.getItem(FROM_KEY);
    if (kept && SURFACES.has(kept)) setFrom(kept);
  }, []);

  const home = backHref(from);

  return (
    <div className="shell shell-parametres">
      <div className="atmosphere" aria-hidden />
      <main className="main main-parametres">
        <nav className="surface-nav" aria-label="Paramètres">
          <Link href="/" className="nav-home">
            Interlocuteurs
          </Link>
          <span className="nav-sep" aria-hidden>
            /
          </span>
          <span className="nav-current">Paramètres</span>
          <Link href={home} className="nav-switch">
            {backLabel(from)}
          </Link>
        </nav>

        <section className="hero" aria-label="Paramètres">
          <div className="hero-copy">
            <p className="brand">Interlocuteurs</p>
            <h1 className="headline">Paramètres</h1>
            <p className="lede">
              Reliez votre compte Plaud. Les enregistrements se choisissent ensuite sur l’import, sur téléphone, iPad ou ordinateur.
            </p>
          </div>
          <PlaudSettingsPanel />
        </section>
      </main>
    </div>
  );
}
