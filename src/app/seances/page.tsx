import Link from "next/link";
import { SeanceAudioPanel } from "../../components/SeanceAudioPanel";

export default function SeancesPage() {
  return (
    <div className="shell">
      <div className="atmosphere" aria-hidden />
      <main className="main">
        <p className="brand">Murmure</p>
        <h1 className="headline">Audio par séance</h1>
        <p className="lede">
          Un enregistrement, une copie par séance. Ce n’est pas une diarisation.
          La diarisation Plaud reste dans Interlocuteurs. Le résumé continue à
          partir du texte.
        </p>
        <p className="lede">
          <Link href="/" className="sister-link">
            Retour à Murmure
          </Link>
        </p>
        <SeanceAudioPanel />
      </main>
    </div>
  );
}
