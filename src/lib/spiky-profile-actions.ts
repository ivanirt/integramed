"use server";

import { revalidatePath } from "next/cache";
import { fhirCreate, fhirRead, fhirSearch, fhirUpdate, type FhirResource } from "./fhir";
import { enforceAction } from "./enforce-action";
import { ensureSpikyEncounter } from "./spiky-encounter";
import {
  canAccessSpikyProfile,
  fromQuestionnaireResponse,
  getSpikyManifest,
  isSafeId,
  pickSpikyProfile,
  toQuestionnaireResponse,
  validateIntakeInput,
} from "./spiky-profile.js";

function subjectId(encounter: FhirResource) {
  const reference = (encounter.subject as { reference?: string } | undefined)?.reference || "";
  return reference.startsWith("Patient/") ? reference.slice("Patient/".length) : "";
}

export async function ensureSpikyEncounterAction(appointmentId: string) {
  await enforceAction("ensureSpikyEncounterAction");
  const started = await ensureSpikyEncounter(appointmentId);
  revalidatePath("/agenda");
  return started;
}

export async function saveSpikyProfileAction(input: unknown) {
  const user = await enforceAction("saveSpikyProfileAction");
  if (!canAccessSpikyProfile(user.role)) {
    throw new Error("Este rol no puede registrar el perfil irregular.");
  }
  const parsed = validateIntakeInput(input);
  if (!parsed.ok) throw new Error(parsed.error);

  const { patientId, encounterId, answers } = parsed.value;
  const encounter = await fhirRead("Encounter", encounterId);
  if (subjectId(encounter) !== patientId) {
    throw new Error("El encuentro no corresponde a ese paciente.");
  }

  const manifest = getSpikyManifest();
  const sessionUser = { id: user.id, name: user.name, role: user.role };
  const resource = toQuestionnaireResponse({ patientId, encounterId, answers }, sessionUser, manifest);
  const existing = await fhirSearch("QuestionnaireResponse", {
    encounter: `Encounter/${encounterId}`,
    subject: `Patient/${patientId}`,
  });
  const current = pickSpikyProfile(
    existing.filter((item) => fromQuestionnaireResponse(item, manifest)),
    manifest,
  );
  if (current?.resource.id) {
    if (!isSafeId(String(current.resource.id))) throw new Error("El perfil guardado no es válido.");
    resource.id = String(current.resource.id);
    await fhirUpdate(resource);
  } else {
    await fhirCreate(resource);
  }

  revalidatePath(`/agenda/preconsulta/${encounterId}`);
  revalidatePath(`/consulta/${encounterId}`);
  revalidatePath("/agenda");
  return { status: resource.status };
}
