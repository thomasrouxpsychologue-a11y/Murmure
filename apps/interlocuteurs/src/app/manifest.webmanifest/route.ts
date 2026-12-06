import { NextResponse } from "next/server";

export function GET() {
  return NextResponse.json(
    {
      name: "Interlocuteurs",
      short_name: "Interlocuteurs",
      description:
        "Étape 1 : import Plaud (tous formats audio) → narration diarisée → texte pour Murmure",
      start_url: "/mobile",
      display: "standalone",
      orientation: "portrait-primary",
      background_color: "#152018",
      theme_color: "#152018",
      lang: "fr",
      icons: [
        { src: "/icon.png", sizes: "512x512", type: "image/png", purpose: "any" },
        {
          src: "/icon.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
        { src: "/apple-icon.png", sizes: "180x180", type: "image/png" },
      ],
      shortcuts: [
        {
          name: "Téléphone",
          short_name: "Mobile",
          description: "Importer Plaud et lire la narration",
          url: "/mobile",
          icons: [{ src: "/icon.png", sizes: "512x512" }],
        },
        {
          name: "Ordinateur",
          short_name: "Bureau",
          description: "Import Plaud bureau, narration pour l’étape 2",
          url: "/desktop",
          icons: [{ src: "/icon.png", sizes: "512x512" }],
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
