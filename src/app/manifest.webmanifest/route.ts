import { NextResponse } from "next/server";

export const runtime = "nodejs";

export function GET() {
  return NextResponse.json(
    {
      name: "Murmure",
      short_name: "Murmure",
      description:
        "Résumé clinique — texte diarisé → plan → document. Diarisation dans Interlocuteurs.",
      start_url: "/mobile",
      display: "standalone",
      background_color: "#102018",
      theme_color: "#102018",
      lang: "fr",
      icons: [
        {
          src: "/icons/icon-192.png",
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: "/icons/icon-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "any maskable",
        },
      ],
      shortcuts: [
        {
          name: "Téléphone",
          short_name: "Mobile",
          description: "Résumé sur téléphone",
          url: "/mobile",
        },
        {
          name: "Ordinateur",
          short_name: "Bureau",
          description: "Résumé sur ordinateur",
          url: "/desktop",
        },
      ],
    },
    {
      headers: {
        "content-type": "application/manifest+json; charset=utf-8",
        "cache-control": "public, max-age=3600",
      },
    },
  );
}
