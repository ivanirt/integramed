import Link from "next/link";
import { redirect } from "next/navigation";
import { SpikyProfileForm } from "@/components/spiky/SpikyProfileForm";
import { displayName, fhirRead, fhirSearch } from "@/lib/fhir";
import { requireScreen } from "@/lib/require";
import { canAccess } from "@/lib/roles";
import {
  canAccessSpikyProfile,
  emptyAnswers,
  getSpikyManifest,
  isSafeId,
  pickSpikyProfile,
} from "@/lib/spiky-profile.js";

function subjectId(reference: string | undefined) {
  if (!reference?.startsWith("Patient/")) return "";
  return reference.slice("Patient/".length);
}

export default async function SpikyPreconsultPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requireScreen("agenda");
  if (!canAccessSpikyProfile(user.role)) {
    redirect(`/?aviso=${encodeURIComponent("Este rol no puede registrar el perfil irregular.")}`);
  }
  const { id } = await params;
  if (!isSafeId(id)) {
    return <Missing title="Encuentro no válido" />;
  }

  const encounter = await fhirRead("Encounter", id).catch(() => null);
  if (!encounter) return <Missing title="No hay encuentro" />;
  const patientId = subjectId((encounter.subject as { reference?: string } | undefined)?.reference);
  if (!isSafeId(patientId)) return <Missing title="El encuentro no tiene un paciente válido" />;

  const [patient, responses] = await Promise.all([
    fhirRead("Patient", patientId).catch(() => null),
    fhirSearch("QuestionnaireResponse", {
      encounter: `Encounter/${id}`,
      subject: `Patient/${patientId}`,
    }).catch(() => []),
  ]);

  const manifest = getSpikyManifest();
  const current = pickSpikyProfile(responses, manifest);
  const consultHref = canAccess(user.role, "consulta")
    ? `/consulta/${id}?paciente=${patientId}`
    : undefined;

  return (
    <SpikyProfileForm
      patientId={patientId}
      patientName={patient ? displayName(patient) : "Paciente"}
      encounterId={id}
      consultHref={consultHref}
      disclaimer={manifest.compliance.banner}
      axes={manifest.intake.axes}
      initial={current?.intake.answers || emptyAnswers(manifest)}
    />
  );
}

function Missing({ title }: { title: string }) {
  return (
    <div className="mx-auto max-w-xl px-4 py-10">
      <h1 className="font-serif text-3xl">{title}</h1>
      <Link href="/agenda" className="mt-4 inline-block underline">
        Agenda
      </Link>
    </div>
  );
}
