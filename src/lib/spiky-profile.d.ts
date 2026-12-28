import type { SpikyProfileSummary } from "../components/spiky/SpikyProfileCard";
import type { SpikyAnswerRow, SpikyAxisForm } from "../components/spiky/SpikyProfileForm";

export type I18nText = { es: string; en: string };

export type SpikyAnswers = Record<string, SpikyAnswerRow>;

export type SpikyIntake = {
  patientId: string;
  encounterId: string;
  answers: SpikyAnswers;
};

export type SpikyManifest = {
  schemaVersion: 1;
  id: string;
  version: string;
  name: I18nText;
  description?: I18nText;
  kind: string;
  defaultEnabled: boolean;
  compliance: {
    banner: I18nText;
    reportFooter?: I18nText;
    forbiddenTerms?: string[];
    requiresCorroboration?: boolean;
  };
  intake: {
    route: string;
    axes: SpikyAxisForm[];
  };
};

export type SpikyResource = {
  resourceType: "QuestionnaireResponse";
  id?: string;
  status: string;
  [key: string]: unknown;
};

export function loadSpikyManifest(): SpikyManifest;
export function getSpikyManifest(): SpikyManifest;
export function isSafeId(value: unknown): boolean;
export function canAccessSpikyProfile(role: string | null | undefined): boolean;
export function emptyAnswers(manifest?: SpikyManifest): SpikyAnswers;
export function validateIntakeInput(
  input: unknown,
  manifest?: SpikyManifest,
): { ok: true; value: SpikyIntake } | { ok: false; error: string };
export function fromQuestionnaireResponse(resource: unknown, manifest?: SpikyManifest): SpikyIntake | null;
export function toQuestionnaireResponse(
  intake: SpikyIntake,
  sessionUser: { id: string; name?: string; role: string },
  manifest?: SpikyManifest,
): SpikyResource;
export function sealQuestionnaireResponse(
  resource: unknown,
  sessionUser: { id: string; name?: string; role: string },
  manifest?: SpikyManifest,
): { ok: true; resource: SpikyResource } | { ok: false; error: string };
export function pickSpikyProfile(
  resources: unknown[],
  manifest?: SpikyManifest,
): { resource: { id?: string; status?: string }; intake: SpikyIntake } | null;
export function summaryFromProfile(
  picked: { resource?: { status?: string }; intake?: SpikyIntake } | null,
  encounterId: string,
  patientId: string,
  manifest?: SpikyManifest,
): SpikyProfileSummary;
export function validateModuleManifest(manifest: unknown): { ok: true } | { ok: false; errors: string[] };
export function findComplianceViolations(manifest: unknown): { path: string; term: string }[];
