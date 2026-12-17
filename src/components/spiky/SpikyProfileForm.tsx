"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { saveSpikyProfileAction } from "@/lib/spiky-profile-actions";
import { Button, Field, Textarea } from "@/components/ui";
import { SpikyDisclaimer } from "@/components/spiky/SpikyDisclaimer";

type Copy = { es: string; en: string };

export type SpikyAxisForm = {
  id: string;
  label: Copy;
  strengths: Copy;
  supportNeeds: Copy;
};

export type SpikyAnswerRow = { strengths: string; supportNeeds: string };

export function SpikyProfileForm({
  patientId,
  patientName,
  encounterId,
  consultHref,
  disclaimer,
  axes,
  initial,
}: {
  patientId: string;
  patientName: string;
  encounterId: string;
  consultHref?: string;
  disclaimer: Copy;
  axes: SpikyAxisForm[];
  initial: Record<string, SpikyAnswerRow>;
}) {
  const router = useRouter();
  const [answers, setAnswers] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  function update(axisId: string, key: keyof SpikyAnswerRow, value: string) {
    setAnswers((prev) => ({
      ...prev,
      [axisId]: { ...prev[axisId], [key]: value },
    }));
  }

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const result = await saveSpikyProfileAction({ patientId, encounterId, answers });
      setSaved(result.status === "completed" ? "Perfil guardado." : "Perfil guardado. Aún puedes completar lo que falte.");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo guardar el perfil.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-10">
      <p className="text-xs uppercase tracking-wide text-[#6D5E52]">Pre-consulta · Spiky profile</p>
      <h1 className="mt-2 font-serif text-4xl">Perfil irregular</h1>
      <p className="mt-2 text-sm text-[#6D5E52]">
        {patientName}. Lo que ya funciona y donde vendría bien un apoyo, en cuatro ejes. Puedes completarlo en recepción
        o antes de abrir la consulta.
      </p>
      <div className="mt-6">
        <SpikyDisclaimer es={disclaimer.es} en={disclaimer.en} />
      </div>
      <form className="mt-6 space-y-6" onSubmit={(event) => void onSubmit(event)}>
        {axes.map((axis) => (
          <section key={axis.id} className="border border-[#EADBCE] bg-white p-4">
            <h2 className="font-serif text-2xl">{axis.label.es}</h2>
            <p className="text-xs text-[#6D5E52]">{axis.label.en}</p>
            <div className="mt-4 space-y-4">
              <PromptField
                prompt={axis.strengths}
                value={answers[axis.id]?.strengths || ""}
                onChange={(value) => update(axis.id, "strengths", value)}
              />
              <PromptField
                prompt={axis.supportNeeds}
                value={answers[axis.id]?.supportNeeds || ""}
                onChange={(value) => update(axis.id, "supportNeeds", value)}
              />
            </div>
          </section>
        ))}
        {error ? <p className="text-sm text-red-800">{error}</p> : null}
        {saved ? <p className="text-sm text-[#241B16]">{saved}</p> : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>
            {busy ? "Guardando…" : "Guardar perfil"}
          </Button>
          <Link href="/agenda" className="border border-[#EADBCE] px-4 py-2 text-sm">
            Agenda
          </Link>
          {consultHref ? (
            <Link href={consultHref} className="border border-[#EADBCE] px-4 py-2 text-sm">
              Ir a la consulta
            </Link>
          ) : null}
        </div>
      </form>
    </div>
  );
}

function PromptField({
  prompt,
  value,
  onChange,
}: {
  prompt: Copy;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field
      label={
        <span>
          <span className="block">{prompt.es}</span>
          <span className="mt-1 block text-xs font-normal text-[#6D5E52]">{prompt.en}</span>
        </span>
      }
    >
      <Textarea rows={3} maxLength={2000} value={value} onChange={(event) => onChange(event.target.value)} />
    </Field>
  );
}
