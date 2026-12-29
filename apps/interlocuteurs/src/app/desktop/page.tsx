import { DiarizeApp } from "../../components/DiarizeApp";
import { ManifestLink } from "../../components/ManifestLink";

export default function DesktopPage() {
  return (
    <>
      <ManifestLink surface="desktop" />
      <DiarizeApp surface="desktop" />
    </>
  );
}
