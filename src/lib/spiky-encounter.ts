import { fhirCreate, fhirRead, fhirSearch, fhirUpdate, displayName, type FhirResource } from "./fhir";
import { requireUser } from "./require";
import { canAccessSpikyProfile, isSafeId } from "./spiky-profile.js";

function patientIdFromAppointment(appt: FhirResource) {
  const parts = (appt.participant as { actor?: { reference?: string } }[] | undefined) || [];
  const ref = parts.find((part) => part.actor?.reference?.startsWith("Patient/"))?.actor?.reference;
  return ref?.replace("Patient/", "") || "";
}

/** Opens the appointment's encounter without revalidating. Safe to call while rendering a redirect. */
export async function ensureSpikyEncounter(appointmentId: string) {
  const user = await requireUser();
  if (!canAccessSpikyProfile(user.role)) {
    throw new Error("Este rol no puede registrar el perfil irregular.");
  }
  if (!isSafeId(appointmentId)) throw new Error("La cita no es válida.");
  // revalidate: false — this runs while the preconsulta page redirects.
  const appt = await fhirRead("Appointment", appointmentId);
  const patientId = patientIdFromAppointment(appt);
  const allEncounters = await fhirSearch("Encounter");
  const existing = allEncounters.filter((enc) =>
    ((enc.appointment as { reference?: string }[] | undefined) || []).some(
      (item) => item.reference === `Appointment/${appointmentId}`,
    ),
  );
  let encounter = existing[0];
  if (!encounter) {
    encounter = await fhirCreate({
      resourceType: "Encounter",
      status: "arrived",
      class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB", display: "ambulatory" },
      subject: { reference: `Patient/${patientId}`, display: displayName(appt) },
      appointment: [{ reference: `Appointment/${appointmentId}` }],
      period: { start: new Date().toISOString() },
    });
    await fhirUpdate({ ...appt, status: "arrived" });
  }
  const started = { encounterId: encounter.id as string, patientId };
  if (!isSafeId(started.encounterId) || !isSafeId(started.patientId)) {
    throw new Error("No se pudo abrir el encuentro de esta cita.");
  }
  return started;
}
