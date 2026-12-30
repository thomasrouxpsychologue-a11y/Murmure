import type { Metadata } from "next";
import { MurmureBridge } from "../../components/MurmureBridge";

export const metadata: Metadata = { title: "Interlocuteurs — Vers Murmure", referrer: "no-referrer" };

export default function MurmureBridgePage() {
  return <MurmureBridge />;
}
