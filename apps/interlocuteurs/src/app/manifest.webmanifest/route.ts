import { NextResponse } from "next/server";

export function GET() {
  return NextResponse.json(
    {
      name: "Interlocuteurs",
      short_name: "Interlocuteurs",
      description: "Diarisation audio précise par interlocuteur",
      start_url: "/",
      display: "standalone",
      background_color: "#152018",
      theme_color: "#152018",
      lang: "fr",
      icons: [
        { src: "/icon.png", sizes: "512x512", type: "image/png" },
        { src: "/apple-icon.png", sizes: "180x180", type: "image/png" },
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
