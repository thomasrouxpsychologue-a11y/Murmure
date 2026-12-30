/**
 * Browsers fetch the manifest without cookies unless asked to send them,
 * and the private app's sign-in gate then answers with HTML.
 */
export function ManifestLink({ surface = "mobile" }: { surface?: "mobile" | "desktop" }) {
  return (
    <link
      rel="manifest"
      href={surface === "desktop" ? "/manifest-desktop.webmanifest" : "/manifest.webmanifest"}
      crossOrigin="use-credentials"
    />
  );
}
