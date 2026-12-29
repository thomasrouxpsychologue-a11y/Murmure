const shortcutIcons = [{ src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" }];

/** Web app manifest. An install from /desktop opens /desktop; every other install opens /mobile. */
export function webManifestResponse(surface: "mobile" | "desktop"): Response {
  const desktop = surface === "desktop";
  const manifest = {
    // Same identity on both surfaces, and the one earlier installs already use.
    id: "/mobile",
    name: "Interlocuteurs",
    short_name: "Interlocuteurs",
    description:
      "Diarisation seule : import Plaud → narration texte. Résumé dans Murmure.",
    start_url: desktop ? "/desktop" : "/mobile",
    scope: "/",
    display: "standalone",
    ...(desktop ? {} : { orientation: "portrait-primary" }),
    background_color: "#152018",
    theme_color: "#152018",
    lang: "fr",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon.png", sizes: "512x512", type: "image/png", purpose: "any" },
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
        icons: shortcutIcons,
      },
      {
        name: "Ordinateur",
        short_name: "Bureau",
        description: "Import Plaud bureau → narration diarisée",
        url: "/desktop",
        icons: shortcutIcons,
      },
    ],
  };
  return new Response(JSON.stringify(manifest), {
    headers: {
      "content-type": "application/manifest+json",
      "cache-control": "public, max-age=3600",
    },
  });
}
