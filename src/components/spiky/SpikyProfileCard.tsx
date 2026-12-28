import Link from "next/link";
import { SpikyDisclaimer } from "@/components/spiky/SpikyDisclaimer";

export type SpikyProfileSummary = {
  recorded: boolean;
  filled: boolean;
  statusLabel: { es: string; en: string };
  editHref: string;
  disclaimer: { es: string; en: string };
  axes: {
    id: string;
    label: { es: string; en: string };
    strengths: string;
    supportNeeds: string;
  }[];
};

export function SpikyProfileCard({ summary }: { summary: SpikyProfileSummary }) {
  return (
    <section className="border border-[#EADBCE] bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-wide text-[#6D5E52]">Pre-consulta</p>
          <h2 className="font-serif text-2xl">Perfil irregular</h2>
          <p className="text-xs text-[#6D5E52]">Spiky profile · {summary.statusLabel.en}</p>
        </div>
        <div className="text-right text-sm">
          <p className="text-[#6D5E52]">{summary.statusLabel.es}</p>
          <Link href={summary.editHref} className="underline">
            {summary.recorded ? "Editar perfil" : "Registrar perfil"}
          </Link>
        </div>
      </div>
      <div className="mt-3">
        <SpikyDisclaimer es={summary.disclaimer.es} en={summary.disclaimer.en} />
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        {summary.axes.map((axis) => (
          <article key={axis.id} className="border border-[#EADBCE] px-3 py-3">
            <h3 className="text-sm font-medium">
              {axis.label.es}
              <span className="ml-2 font-normal text-[#6D5E52]">{axis.label.en}</span>
            </h3>
            <AxisLine label="Lo que ya funciona" text={axis.strengths} />
            <AxisLine label="Apoyo" text={axis.supportNeeds} />
          </article>
        ))}
      </div>
    </section>
  );
}

function AxisLine({ label, text }: { label: string; text: string }) {
  return (
    <p className="mt-2 text-sm leading-relaxed">
      <span className="text-[#6D5E52]">{label}: </span>
      {text ? <span className="whitespace-pre-wrap">{text}</span> : <span className="text-[#6D5E52]">Sin registro</span>}
    </p>
  );
}
