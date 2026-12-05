import { NextResponse } from "next/server";

export function GET() {
  return NextResponse.json(
    {
      name: "Interlocuteurs",
      short_name: "Interlocuteurs",
      description:
        "Diarisation Plaud sur téléphone — import ou micro, puis journal Murmure",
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
          description: "Enregistrer ou importer sur téléphone",
          url: "/mobile",
          icons: [{ src: "/icon.png", sizes: "512x512" }],
        },
        {
          name: "Ordinateur",
          short_name: "Bureau",
          description: "Import bureau et frise large",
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
