import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** FHIR ids we accept. Dots and slashes are rejected so a reference cannot traverse. */
export const SPIKY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const MAX_ANSWER_LENGTH = 2000;

export const SPIKY_ROLES = Object.freeze([
  "receptionist",
  "nurse",
  "doctor",
  "therapist",
  "admin",
]);

const KNOWN_ROLES = ["doctor", "therapist", "nurse", "receptionist", "admin", "lab", "pharmacist"];
const KINDS = new Set(["core", "screen", "modality", "tool"]);
const EVIDENCE = new Set([
  "clinical_validated",
  "clinical_reference",
  "complementary_orientative",
  "unverified",
]);
const VALUE_TYPES = new Set(["quantity", "string", "coded", "boolean"]);
const ALLOWED_KEYS = new Set([
  "schemaVersion",
  "id",
  "version",
  "name",
  "description",
  "kind",
  "defaultEnabled",
  "dependsOn",
  "screens",
  "permissions",
  "consult",
  "vault",
  "fhir",
  "findings",
  "ai",
  "compliance",
  "clinicSettings",
  "legacy",
  "intake",
]);

const MODULE_ID_RE = /^[a-z][a-z0-9_]{1,39}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const KIND_RE = /^[a-z][a-z0-9_.]{0,80}$/;
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

const QUESTIONNAIRE_URL = "https://integramed.app/fhir/Questionnaire/spiky-profile";
const EVIDENCE_URL = "https://integramed.app/fhir/StructureDefinition/finding-evidence";
const FLAG_SYSTEM = "https://integramed.app/fhir/CodeSystem/finding-flags";
const ROLE_URL = "https://integramed.app/fhir/StructureDefinition/spiky-profile-author-role";

let cachedManifest;

function manifestCandidates() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [
    path.resolve(here, "../../modules/spiky_profile/module.json"),
    path.resolve(process.cwd(), "modules/spiky_profile/module.json"),
  ];
}

export function loadSpikyManifest() {
  const tried = [];
  for (const candidate of manifestCandidates()) {
    try {
      return JSON.parse(readFileSync(candidate, "utf8"));
    } catch (err) {
      if (err && err.code === "ENOENT") {
        tried.push(candidate);
        continue;
      }
      throw err;
    }
  }
  throw new Error(`No se encontró modules/spiky_profile/module.json (${tried.join(", ")})`);
}

export function getSpikyManifest() {
  if (!cachedManifest) cachedManifest = loadSpikyManifest();
  return cachedManifest;
}

export function isSafeId(value) {
  return typeof value === "string" && SPIKY_ID_RE.test(value);
}

export function canAccessSpikyProfile(role) {
  return SPIKY_ROLES.includes(role);
}

export function parseTypedRef(reference, type) {
  if (typeof reference !== "string" || typeof type !== "string" || !type) return null;
  const prefix = `${type}/`;
  if (!reference.startsWith(prefix)) return null;
  const id = reference.slice(prefix.length);
  if (!isSafeId(id)) return null;
  return id;
}

function fail(error) {
  return { ok: false, error };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isI18n(value, max = 800) {
  if (!isPlainObject(value)) return false;
  if (typeof value.es !== "string" || typeof value.en !== "string") return false;
  const es = value.es.trim();
  const en = value.en.trim();
  return es.length > 0 && en.length > 0 && es.length <= max && en.length <= max;
}

export function sanitizeAnswer(value) {
  if (typeof value !== "string") return fail("Cada respuesta debe ser texto.");
  const cleaned = value
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  if (cleaned.length > MAX_ANSWER_LENGTH) {
    return fail(`Cada respuesta admite hasta ${MAX_ANSWER_LENGTH} caracteres.`);
  }
  return { ok: true, value: cleaned };
}

function axisList(manifest = getSpikyManifest()) {
  const axes = manifest?.intake?.axes;
  if (!Array.isArray(axes) || axes.length === 0) {
    throw new Error("El manifiesto del perfil irregular no declara ejes.");
  }
  return axes;
}

export function emptyAnswers(manifest = getSpikyManifest()) {
  const answers = {};
  for (const axis of axisList(manifest)) {
    answers[axis.id] = { strengths: "", supportNeeds: "" };
  }
  return answers;
}

export function validateIntakeInput(input, manifest = getSpikyManifest()) {
  if (!isPlainObject(input)) return fail("El perfil no tiene un formato válido.");
  const allowed = new Set(["patientId", "encounterId", "answers"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return fail("El perfil incluye un campo que no se acepta.");
  }
  if (!isSafeId(input.patientId)) return fail("El paciente no es válido.");
  if (!isSafeId(input.encounterId)) return fail("El encuentro no es válido.");
  if (!isPlainObject(input.answers)) return fail("Faltan las respuestas del perfil.");

  const axes = axisList(manifest);
  const expected = new Set(axes.map((axis) => axis.id));
  const received = Object.keys(input.answers);
  if (received.length !== expected.size || received.some((key) => !expected.has(key))) {
    return fail("Los ejes del perfil no coinciden.");
  }

  const answers = {};
  for (const axis of axes) {
    const row = input.answers[axis.id];
    if (!isPlainObject(row)) return fail("Cada eje necesita texto de fortalezas y de apoyo.");
    const rowKeys = Object.keys(row);
    if (rowKeys.length !== 2 || rowKeys.some((key) => key !== "strengths" && key !== "supportNeeds")) {
      return fail("Cada eje solo admite fortalezas y apoyo.");
    }
    const strengths = sanitizeAnswer(row.strengths);
    if (!strengths.ok) return strengths;
    const supportNeeds = sanitizeAnswer(row.supportNeeds);
    if (!supportNeeds.ok) return supportNeeds;
    answers[axis.id] = { strengths: strengths.value, supportNeeds: supportNeeds.value };
  }

  return {
    ok: true,
    value: {
      patientId: input.patientId,
      encounterId: input.encounterId,
      answers,
    },
  };
}

function questionnaireCanonical(manifest) {
  return `${QUESTIONNAIRE_URL}|${manifest.version}`;
}

function answerOf(item) {
  if (!item) return { ok: true, value: "" };
  const answers = item.answer;
  if (answers == null) return { ok: true, value: "" };
  if (!Array.isArray(answers) || answers.length === 0) return { ok: true, value: "" };
  if (answers.length !== 1 || !isPlainObject(answers[0]) || !("valueString" in answers[0])) {
    return fail("Una respuesta del perfil no es texto.");
  }
  return sanitizeAnswer(answers[0].valueString);
}

function collectItems(items, into) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    if (typeof item.linkId === "string") into.set(item.linkId, item);
    if (Array.isArray(item.item)) collectItems(item.item, into);
  }
}

export function fromQuestionnaireResponse(resource, manifest = getSpikyManifest()) {
  if (!isPlainObject(resource) || resource.resourceType !== "QuestionnaireResponse") return null;
  const canonical = questionnaireCanonical(manifest);
  const questionnaire = resource.questionnaire;
  if (
    questionnaire != null &&
    questionnaire !== canonical &&
    questionnaire !== QUESTIONNAIRE_URL
  ) {
    return null;
  }
  const patientId = parseTypedRef(resource.subject?.reference, "Patient");
  const encounterId = parseTypedRef(resource.encounter?.reference, "Encounter");
  if (!patientId || !encounterId) return null;

  const items = new Map();
  collectItems(resource.item, items);
  const answers = {};
  for (const axis of axisList(manifest)) {
    const strengths = answerOf(items.get(`${axis.id}.strengths`));
    const supportNeeds = answerOf(items.get(`${axis.id}.support_needs`));
    if (!strengths.ok || !supportNeeds.ok) return null;
    answers[axis.id] = { strengths: strengths.value, supportNeeds: supportNeeds.value };
  }
  return { patientId, encounterId, answers };
}

function displayName(name) {
  if (typeof name !== "string") return "";
  const cleaned = name.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  return cleaned.slice(0, 120);
}

function hasText(answers) {
  return Object.values(answers).some((row) => row.strengths || row.supportNeeds);
}

function isComplete(answers) {
  return Object.values(answers).every((row) => row.strengths && row.supportNeeds);
}

export function toQuestionnaireResponse(intake, sessionUser, manifest = getSpikyManifest()) {
  if (!sessionUser || !isSafeId(sessionUser.id) || !canAccessSpikyProfile(sessionUser.role)) {
    throw new Error("La sesión no puede firmar el perfil irregular.");
  }
  const checked = validateIntakeInput(intake, manifest);
  if (!checked.ok) throw new Error(checked.error);
  const { patientId, encounterId, answers } = checked.value;
  const banner = manifest.compliance.banner;
  const author = {
    reference: `Practitioner/${sessionUser.id}`,
  };
  const name = displayName(sessionUser.name);
  if (name) author.display = name;

  return {
    resourceType: "QuestionnaireResponse",
    questionnaire: questionnaireCanonical(manifest),
    status: isComplete(answers) ? "completed" : "in-progress",
    subject: { reference: `Patient/${patientId}` },
    encounter: { reference: `Encounter/${encounterId}` },
    authored: new Date().toISOString(),
    author,
    source: { reference: `Patient/${patientId}` },
    identifier: [{ system: QUESTIONNAIRE_URL, value: manifest.version }],
    item: [
      ...axisList(manifest).map((axis) => ({
        linkId: axis.id,
        text: axis.label.es,
        item: [
          {
            linkId: `${axis.id}.strengths`,
            text: axis.strengths.es,
            answer: [{ valueString: answers[axis.id].strengths }],
          },
          {
            linkId: `${axis.id}.support_needs`,
            text: axis.supportNeeds.es,
            answer: [{ valueString: answers[axis.id].supportNeeds }],
          },
        ],
      })),
      {
        linkId: "disclaimer",
        text: banner.es,
        answer: [{ valueString: banner.en }],
      },
    ],
    extension: [
      {
        url: EVIDENCE_URL,
        extension: [
          { url: "evidenceLevel", valueCode: "complementary_orientative" },
          { url: "orientativeOnly", valueBoolean: true },
          { url: "moduleId", valueCode: manifest.id },
        ],
      },
      { url: ROLE_URL, valueCode: sessionUser.role },
    ],
    meta: {
      tag: [{ system: FLAG_SYSTEM, code: "orientative" }],
    },
  };
}

/**
 * Rebuilds a QuestionnaireResponse from its clinical fields and stamps the
 * signed-in practitioner. Client author, role, and disclaimer text are dropped.
 */
export function sealQuestionnaireResponse(resource, sessionUser, manifest = getSpikyManifest()) {
  if (!isPlainObject(resource)) return fail("El recurso no es válido.");
  if (resource.resourceType !== "QuestionnaireResponse") {
    return fail("El recurso debe ser QuestionnaireResponse.");
  }
  const intake = fromQuestionnaireResponse(resource, manifest);
  if (!intake) return fail("El perfil no se pudo leer. Revisa paciente, encuentro y respuestas.");
  let sealed;
  try {
    sealed = toQuestionnaireResponse(intake, sessionUser, manifest);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "No se pudo preparar el perfil.");
  }
  if (resource.id != null && resource.id !== "") {
    if (!isSafeId(resource.id)) return fail("El id del recurso no es válido.");
    sealed.id = resource.id;
  }
  return { ok: true, resource: sealed };
}

export function pickSpikyProfile(resources, manifest = getSpikyManifest()) {
  const rows = [];
  for (const resource of resources || []) {
    const intake = fromQuestionnaireResponse(resource, manifest);
    if (!intake) continue;
    rows.push({ resource, intake });
  }
  rows.sort((a, b) => {
    const left = String(a.resource.authored || a.resource.meta?.lastUpdated || "");
    const right = String(b.resource.authored || b.resource.meta?.lastUpdated || "");
    return right.localeCompare(left);
  });
  return rows[0] || null;
}

export function summaryFromProfile(picked, encounterId, patientId, manifest = getSpikyManifest()) {
  const answers = picked?.intake?.answers || emptyAnswers(manifest);
  const recorded = Boolean(picked);
  const filled = hasText(answers);
  const status = picked?.resource?.status || "";
  let statusLabel = { es: "Sin registro", en: "Not recorded yet" };
  if (recorded && filled && status === "completed") statusLabel = { es: "Completo", en: "Complete" };
  else if (recorded && filled) statusLabel = { es: "En curso", en: "In progress" };
  else if (recorded) statusLabel = { es: "En curso", en: "In progress" };

  return {
    recorded,
    filled,
    statusLabel,
    editHref: `/agenda/preconsulta/${encodeURIComponent(encounterId)}?paciente=${encodeURIComponent(patientId)}`,
    disclaimer: {
      es: manifest.compliance.banner.es,
      en: manifest.compliance.banner.en,
    },
    axes: axisList(manifest).map((axis) => ({
      id: axis.id,
      label: { es: axis.label.es, en: axis.label.en },
      strengths: answers[axis.id]?.strengths || "",
      supportNeeds: answers[axis.id]?.supportNeeds || "",
    })),
  };
}

function pushI18n(errors, value, label, max) {
  if (!isI18n(value, max)) errors.push(`${label} necesita texto en es y en.`);
}

export function validateModuleManifest(manifest) {
  const errors = [];
  if (!isPlainObject(manifest)) return { ok: false, errors: ["El manifiesto debe ser un objeto."] };
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`Campo no reconocido: ${key}.`);
  }
  if (manifest.schemaVersion !== 1) errors.push("schemaVersion debe ser 1.");
  if (typeof manifest.id !== "string" || !MODULE_ID_RE.test(manifest.id)) {
    errors.push("id debe ser snake_case (2 a 40 caracteres).");
  }
  if (typeof manifest.version !== "string" || !SEMVER_RE.test(manifest.version)) {
    errors.push("version debe ser semver (por ejemplo 0.1.0).");
  }
  pushI18n(errors, manifest.name, "name", 120);
  if (manifest.description != null) pushI18n(errors, manifest.description, "description", 600);
  if (!KINDS.has(manifest.kind)) errors.push("kind debe ser core, screen, modality o tool.");
  if (typeof manifest.defaultEnabled !== "boolean") errors.push("defaultEnabled debe ser boolean.");
  if (manifest.dependsOn != null) {
    if (!Array.isArray(manifest.dependsOn) || manifest.dependsOn.some((id) => typeof id !== "string" || !MODULE_ID_RE.test(id))) {
      errors.push("dependsOn debe listar ids de módulo.");
    }
  }
  if (manifest.permissions != null) {
    if (!isPlainObject(manifest.permissions)) errors.push("permissions debe ser un objeto.");
    else {
      for (const [action, roles] of Object.entries(manifest.permissions)) {
        if (!KIND_RE.test(action)) errors.push(`Acción no válida: ${action}.`);
        if (!Array.isArray(roles) || roles.length === 0 || roles.some((role) => !KNOWN_ROLES.includes(role))) {
          errors.push(`Los roles de ${action} no son válidos.`);
        }
      }
    }
  }
  if (manifest.consult != null) {
    if (!isPlainObject(manifest.consult) || typeof manifest.consult.panel !== "boolean" || typeof manifest.consult.defaultSelected !== "boolean") {
      errors.push("consult necesita panel y defaultSelected boolean.");
    }
  }
  if (manifest.fhir != null) validateFhir(manifest.fhir, errors);
  if (manifest.findings != null) validateFindings(manifest, errors);
  if (manifest.compliance != null) validateCompliance(manifest.compliance, errors);
  if (manifest.intake != null) validateIntake(manifest.intake, errors);
  const orientative = Array.isArray(manifest.findings) && manifest.findings.some((item) => item?.orientativeOnly === true);
  if (orientative) {
    if (!isI18n(manifest.compliance?.banner, 800)) {
      errors.push("Un hallazgo orientativo exige compliance.banner en es y en.");
    }
    if (!isI18n(manifest.compliance?.reportFooter, 800)) {
      errors.push("Un hallazgo orientativo exige compliance.reportFooter en es y en.");
    }
    if (!Array.isArray(manifest.compliance?.forbiddenTerms) || manifest.compliance.forbiddenTerms.length === 0) {
      errors.push("Un hallazgo orientativo exige compliance.forbiddenTerms.");
    }
    if (manifest.compliance?.requiresCorroboration !== true) {
      errors.push("Un hallazgo orientativo exige requiresCorroboration: true.");
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

function validateFhir(fhir, errors) {
  if (!isPlainObject(fhir) || !Array.isArray(fhir.resources) || fhir.resources.length === 0) {
    errors.push("fhir.resources debe listar al menos un recurso.");
    return;
  }
  for (const resource of fhir.resources) {
    if (!isPlainObject(resource) || typeof resource.type !== "string" || !resource.type.trim()) {
      errors.push("Cada recurso FHIR necesita type.");
    } else if (typeof resource.purpose !== "string" || !resource.purpose.trim()) {
      errors.push(`El recurso ${resource.type} necesita purpose.`);
    }
  }
  if (fhir.codeSystems != null) {
    if (!Array.isArray(fhir.codeSystems)) errors.push("fhir.codeSystems debe ser una lista.");
    else {
      for (const system of fhir.codeSystems) {
        if (!isPlainObject(system) || typeof system.url !== "string" || !system.url.startsWith("https://")) {
          errors.push("Cada codeSystem necesita una url https.");
        } else if (typeof system.description !== "string" || !system.description.trim()) {
          errors.push("Cada codeSystem necesita description.");
        }
      }
    }
  }
}

function validateFindings(manifest, errors) {
  if (!Array.isArray(manifest.findings)) {
    errors.push("findings debe ser una lista.");
    return;
  }
  for (const finding of manifest.findings) {
    if (!isPlainObject(finding) || typeof finding.kind !== "string" || !KIND_RE.test(finding.kind)) {
      errors.push("Cada finding necesita kind.");
      continue;
    }
    pushI18n(errors, finding.label, `findings.${finding.kind}.label`, 160);
    if (!VALUE_TYPES.has(finding.valueType)) errors.push(`valueType no válido en ${finding.kind}.`);
    if (typeof finding.codeSystem !== "string" || !finding.codeSystem.startsWith("https://")) {
      errors.push(`codeSystem no válido en ${finding.kind}.`);
    }
    if (!EVIDENCE.has(finding.evidenceLevel)) errors.push(`evidenceLevel no válido en ${finding.kind}.`);
    if (typeof finding.orientativeOnly !== "boolean") errors.push(`orientativeOnly no válido en ${finding.kind}.`);
  }
}

function validateCompliance(compliance, errors) {
  if (!isPlainObject(compliance)) {
    errors.push("compliance debe ser un objeto.");
    return;
  }
  if (compliance.banner != null) pushI18n(errors, compliance.banner, "compliance.banner", 800);
  if (compliance.reportFooter != null) pushI18n(errors, compliance.reportFooter, "compliance.reportFooter", 800);
  if (compliance.forbiddenTerms != null) {
    if (
      !Array.isArray(compliance.forbiddenTerms) ||
      compliance.forbiddenTerms.some((term) => typeof term !== "string" || !term.trim())
    ) {
      errors.push("forbiddenTerms debe ser una lista de textos.");
    }
  }
  if (compliance.requiresCorroboration != null && typeof compliance.requiresCorroboration !== "boolean") {
    errors.push("requiresCorroboration debe ser boolean.");
  }
}

function validateIntake(intake, errors) {
  if (!isPlainObject(intake)) {
    errors.push("intake debe ser un objeto.");
    return;
  }
  if (typeof intake.route !== "string" || !intake.route.startsWith("/")) {
    errors.push("intake.route debe empezar por /.");
  }
  const names = new Set();
  if (!Array.isArray(intake.required)) errors.push("intake.required debe listar las entradas.");
  else {
    for (const field of intake.required) {
      if (!isPlainObject(field) || typeof field.name !== "string" || !FIELD_RE.test(field.name)) {
        errors.push("Cada entrada requerida necesita name.");
        continue;
      }
      names.add(field.name);
      if (field.type !== "id") errors.push(`${field.name} debe ser de tipo id.`);
      pushI18n(errors, field.description, `intake.${field.name}`, 300);
    }
  }
  if (!names.has("patientId") || !names.has("encounterId")) {
    errors.push("intake.required debe incluir patientId y encounterId.");
  }
  if (!isPlainObject(intake.outputs) || intake.outputs.resource !== "QuestionnaireResponse") {
    errors.push("intake.outputs.resource debe ser QuestionnaireResponse.");
  }
  if (!Array.isArray(intake.axes) || intake.axes.length === 0) {
    errors.push("intake.axes debe listar los ejes.");
    return;
  }
  const seen = new Set();
  for (const axis of intake.axes) {
    if (!isPlainObject(axis) || typeof axis.id !== "string" || !MODULE_ID_RE.test(axis.id)) {
      errors.push("Cada eje necesita un id snake_case.");
      continue;
    }
    if (seen.has(axis.id)) errors.push(`Eje repetido: ${axis.id}.`);
    seen.add(axis.id);
    pushI18n(errors, axis.label, `intake.${axis.id}.label`, 80);
    pushI18n(errors, axis.strengths, `intake.${axis.id}.strengths`, 400);
    pushI18n(errors, axis.supportNeeds, `intake.${axis.id}.supportNeeds`, 400);
  }
}

function walkStrings(value, pathName, skip, out) {
  if (skip.has(pathName)) return;
  if (typeof value === "string") {
    out.push({ path: pathName, text: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, `${pathName}[${index}]`, skip, out));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      walkStrings(child, pathName ? `${pathName}.${key}` : key, skip, out);
    }
  }
}

/** R13: forbidden terms may appear only in the fixed banner and report footer. */
export function findComplianceViolations(manifest) {
  const terms = (manifest?.compliance?.forbiddenTerms || []).map((term) => String(term).toLowerCase());
  const skip = new Set(["compliance.banner", "compliance.reportFooter", "compliance.forbiddenTerms"]);
  const strings = [];
  walkStrings(manifest, "", skip, strings);
  const hits = [];
  for (const entry of strings) {
    const haystack = entry.text.toLowerCase();
    for (const term of terms) {
      if (term && haystack.includes(term)) hits.push({ path: entry.path, term });
    }
  }
  return hits;
}
