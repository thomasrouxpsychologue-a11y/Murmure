import type { Metadata } from "next";
import { CutApp } from "../../components/CutApp";

export const metadata: Metadata = { title: "Interlocuteurs — Découpe audio" };

export default function DecoupePage() {
  return <CutApp />;
}
