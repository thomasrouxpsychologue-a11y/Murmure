import { DiarizeApp } from "../../components/DiarizeApp";
import { ManifestLink } from "../../components/ManifestLink";

export default function MobilePage() {
  return (
    <>
      <ManifestLink />
      <DiarizeApp surface="mobile" />
    </>
  );
}
