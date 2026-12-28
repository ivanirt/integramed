import { startConsultFromAppointment } from "./actions";
import { requireUser } from "./require";
import { canAccessSpikyProfile, isSafeId } from "./spiky-profile.js";

/** Opens the appointment's encounter without revalidating. Safe to call while rendering a redirect. */
export async function ensureSpikyEncounter(appointmentId: string) {
  const user = await requireUser();
  if (!canAccessSpikyProfile(user.role)) {
    throw new Error("Este rol no puede registrar el perfil irregular.");
  }
  if (!isSafeId(appointmentId)) throw new Error("La cita no es válida.");
  const started = await startConsultFromAppointment(appointmentId, { revalidate: false });
  if (!isSafeId(started.encounterId) || !isSafeId(started.patientId)) {
    throw new Error("No se pudo abrir el encuentro de esta cita.");
  }
  return started;
}
