import Link from "next/link";
import { redirect } from "next/navigation";
import { ensureSpikyEncounter } from "@/lib/spiky-encounter";
import { requireScreen } from "@/lib/require";
import { canAccessSpikyProfile } from "@/lib/spiky-profile.js";

function isNextRedirect(err: unknown) {
  return Boolean(
    err &&
      typeof err === "object" &&
      "digest" in err &&
      typeof (err as { digest?: unknown }).digest === "string" &&
      (err as { digest: string }).digest.startsWith("NEXT_REDIRECT"),
  );
}

export default async function SpikyFromAppointmentPage({
  params,
}: {
  params: Promise<{ appointmentId: string }>;
}) {
  const user = await requireScreen("agenda");
  if (!canAccessSpikyProfile(user.role)) {
    redirect(`/?aviso=${encodeURIComponent("Este rol no puede registrar el perfil irregular.")}`);
  }
  const { appointmentId } = await params;
  let started: { encounterId: string; patientId: string };
  try {
    started = await ensureSpikyEncounter(appointmentId);
  } catch (err) {
    if (isNextRedirect(err)) throw err;
    const message = err instanceof Error ? err.message : "No se pudo abrir el perfil de esta cita.";
    return (
      <div className="mx-auto max-w-xl px-4 py-10">
        <h1 className="font-serif text-3xl">No se abrió el perfil</h1>
        <p className="mt-3 text-sm text-[#6D5E52]">{message}</p>
        <Link href="/agenda" className="mt-4 inline-block underline">
          Agenda
        </Link>
      </div>
    );
  }
  redirect(`/agenda/preconsulta/${started.encounterId}?paciente=${started.patientId}`);
}
