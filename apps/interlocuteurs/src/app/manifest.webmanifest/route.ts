import { NextResponse } from "next/server";

export function GET() {
  return NextResponse.json(
    {
      name: "Interlocuteurs",
      short_name: "Interlocuteurs",
      description:
        "Diarisation seule : import Plaud → narration texte. Résumé dans Murmure.",
      start_url: "/mobile",
      display: "standalone",
      orientation: "portrait-primary",
      background_color: "#152018",
      theme_color: "#152018",
      lang: "fr",
      icons: [
        { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        {
          src: "/icons/icon-maskable-512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
      shortcuts: [
        {
          name: "Téléphone",
          short_name: "Mobile",
          description: "Importer Plaud et lire la narration",
          url: "/mobile",
          icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }],
        },
        {
          name: "Ordinateur",
          short_name: "Bureau",
          description: "Import Plaud bureau → narration diarisée",
          url: "/desktop",
          icons: [{ src: "/icons/icon-192.png", sizes: "192x192" }],
        },
      ],
    },
    {
      headers: {
        "content-type": "application/manifest+json",
        "cache-control": "public, max-age=3600",
      },
    },
  );
}
