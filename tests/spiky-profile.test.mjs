import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FHIR_RESOURCE_TYPES, parseFhirTarget } from "../src/lib/fhir-path.js";
import { createLocalFhirHandler } from "../server/localFhir.js";
import { applySpikyProfileGuard } from "../server/spikyProfileGuard.js";
import { signSession } from "../server/sessionAuth.js";
import {
  MAX_ANSWER_LENGTH,
  SPIKY_ROLES,
  canAccessSpikyProfile,
  emptyAnswers,
  findComplianceViolations,
  fromQuestionnaireResponse,
  getSpikyManifest,
  loadSpikyManifest,
  sealQuestionnaireResponse,
  toQuestionnaireResponse,
  validateIntakeInput,
  validateModuleManifest,
} from "../src/lib/spiky-profile.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(fs.readFileSync(path.join(repo, "modules/spiky_profile/module.json"), "utf8"));
const AXIS_IDS = ["sensory", "executive_function", "communication", "emotional_experience"];
const ALLOWED_ROLES = ["receptionist", "nurse", "doctor", "therapist", "admin"];

function answers(patch = {}) {
  const base = emptyAnswers(manifest);
  for (const [axisId, row] of Object.entries(patch)) {
    base[axisId] = { ...base[axisId], ...row };
  }
  return base;
}

function intake(patch = {}, ids = {}) {
  return {
    patientId: ids.patientId === undefined ? "pat1" : ids.patientId,
    encounterId: ids.encounterId === undefined ? "enc1" : ids.encounterId,
    answers: answers(patch),
  };
}

const doctorUser = { id: "prac1", name: "Ivan", role: "doctor" };

test("the spiky profile manifest matches the module contract", () => {
  const loaded = loadSpikyManifest();
  assert.deepEqual(loaded, manifest);
  assert.deepEqual(getSpikyManifest(), manifest);
  const result = validateModuleManifest(manifest);
  assert.deepEqual(result, { ok: true });
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, "spiky_profile");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.kind, "tool");
  assert.equal(manifest.defaultEnabled, true);
  assert.deepEqual(manifest.dependsOn, ["patients"]);
  assert.equal(manifest.name.es, "Perfil irregular (pre-consulta)");
  assert.equal(manifest.name.en, "Spiky Profile (Pre-consultation)");
  assert.equal(manifest.fhir.resources[0].type, "QuestionnaireResponse");
  assert.equal(manifest.intake.outputs.resource, "QuestionnaireResponse");
  assert.deepEqual(manifest.intake.required.map((field) => field.name), ["patientId", "encounterId"]);
  assert.deepEqual(manifest.intake.axes.map((axis) => axis.id), AXIS_IDS);
  for (const axis of manifest.intake.axes) {
    assert.ok(axis.strengths.es && axis.strengths.en);
    assert.ok(axis.supportNeeds.es && axis.supportNeeds.en);
  }
  assert.equal(manifest.compliance.requiresCorroboration, true);
  assert.match(manifest.compliance.banner.es, /No es un diagnóstico clínico/);
  assert.match(manifest.compliance.banner.es, /no sustituye la valoración médica/);
  assert.match(manifest.compliance.banner.en, /not a clinical diagnosis/i);
  assert.match(manifest.compliance.banner.en, /does not replace a medical evaluation/i);
  assert.equal(manifest.compliance.reportFooter.es, manifest.compliance.banner.es);
  for (const action of ["intake.read", "intake.write"]) {
    assert.deepEqual(manifest.permissions[action], ALLOWED_ROLES);
  }
  assert.equal(manifest.findings.every((finding) => finding.orientativeOnly === true), true);
});

test("a manifest with an orientative finding and no banner is rejected", () => {
  const result = validateModuleManifest({
    schemaVersion: 1,
    id: "example_tool",
    version: "0.1.0",
    name: { es: "Ejemplo", en: "Example" },
    kind: "tool",
    defaultEnabled: false,
    findings: [
      {
        kind: "example.sign",
        label: { es: "Señal", en: "Sign" },
        valueType: "string",
        codeSystem: "https://integramed.app/fhir/CodeSystem/example",
        evidenceLevel: "complementary_orientative",
        orientativeOnly: true,
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /banner/);
  assert.match(result.errors.join("\n"), /requiresCorroboration/);
});

test("question copy stays free of forbidden clinical terms", () => {
  assert.deepEqual(findComplianceViolations(manifest), []);
  const dirty = structuredClone(manifest);
  dirty.intake.axes[0].strengths.es = "Esto es un diagnóstico.";
  const hits = findComplianceViolations(dirty);
  assert.equal(hits.some((hit) => hit.term === "diagnóstico" && hit.path.includes("strengths")), true);
});

test("intake validation accepts a full profile and rejects unsafe ids and extra authors", () => {
  const valid = validateIntakeInput(intake({ sensory: { strengths: "La luz suave\nya me acomoda." } }));
  assert.equal(valid.ok, true);
  assert.equal(valid.value.answers.sensory.strengths, "La luz suave\nya me acomoda.");
  assert.equal(valid.value.answers.communication.supportNeeds, "");

  const stripped = validateIntakeInput(intake({ sensory: { strengths: "hola\u0000" } }));
  assert.equal(stripped.ok, true);
  assert.equal(stripped.value.answers.sensory.strengths, "hola");

  for (const patientId of ["../x", "a/b", "..", ".", "", "a".repeat(65), "abc.def", "%2e%2e", "a b", "Patient/abc"]) {
    const result = validateIntakeInput(intake({}, { patientId }));
    assert.equal(result.ok, false, patientId);
    assert.match(result.error, /paciente/i);
  }
  const badEncounter = validateIntakeInput(intake({}, { encounterId: "enc/1" }));
  assert.equal(badEncounter.ok, false);
  assert.match(badEncounter.error, /encuentro/i);

  const long = validateIntakeInput(intake({ sensory: { strengths: "x".repeat(MAX_ANSWER_LENGTH + 1) } }));
  assert.equal(long.ok, false);
  assert.match(long.error, /2000/);

  const typed = validateIntakeInput(intake({ sensory: { strengths: 12 } }));
  assert.equal(typed.ok, false);

  for (const extra of ["author", "authorId", "practitionerId", "practitioner", "id"]) {
    const result = validateIntakeInput({ ...intake(), [extra]: "forged" });
    assert.equal(result.ok, false, extra);
    assert.match(result.error, /no se acepta/i);
  }

  const missingAxis = intake();
  delete missingAxis.answers.emotional_experience;
  assert.equal(validateIntakeInput(missingAxis).ok, false);
});

test("QuestionnaireResponse round-trips answers and stamps the session author", () => {
  const resource = toQuestionnaireResponse(
    intake({
      sensory: { strengths: "Ruido bajo", supportNeeds: "Menos luz directa" },
      communication: { strengths: "Escribir primero" },
    }),
    doctorUser,
  );
  assert.equal(resource.resourceType, "QuestionnaireResponse");
  assert.equal(resource.status, "in-progress");
  assert.equal(resource.subject.reference, "Patient/pat1");
  assert.equal(resource.encounter.reference, "Encounter/enc1");
  assert.equal(resource.author.reference, "Practitioner/prac1");
  assert.equal(resource.author.display, "Ivan");
  assert.equal(resource.source.reference, "Patient/pat1");
  assert.equal(resource.extension.find((item) => item.url.endsWith("author-role")).valueCode, "doctor");
  assert.equal(resource.meta.tag[0].code, "orientative");
  assert.equal(resource.item.at(-1).text, manifest.compliance.banner.es);
  assert.equal(resource.item.at(-1).answer[0].valueString, manifest.compliance.banner.en);

  const read = fromQuestionnaireResponse(resource);
  assert.equal(read.answers.sensory.strengths, "Ruido bajo");
  assert.equal(read.answers.sensory.supportNeeds, "Menos luz directa");
  assert.equal(read.answers.communication.strengths, "Escribir primero");
  assert.equal(read.patientId, "pat1");

  const complete = toQuestionnaireResponse(
    intake(Object.fromEntries(AXIS_IDS.map((id) => [id, { strengths: "sí", supportNeeds: "apoyo" }]))),
    doctorUser,
  );
  assert.equal(complete.status, "completed");

  const forged = structuredClone(resource);
  forged.author = { reference: "Practitioner/hacker", display: "Hacker" };
  forged.item.find((item) => item.linkId === "disclaimer").text = "Esto diagnostica.";
  const sealed = sealQuestionnaireResponse(forged, { id: "nurse1", name: "Ana", role: "nurse" });
  assert.equal(sealed.ok, true);
  assert.equal(sealed.resource.author.reference, "Practitioner/nurse1");
  assert.equal(sealed.resource.item.at(-1).text, manifest.compliance.banner.es);
  assert.equal(fromQuestionnaireResponse(sealed.resource).answers.sensory.strengths, "Ruido bajo");

  const traversed = structuredClone(resource);
  traversed.subject = { reference: "Patient/../Practitioner/x" };
  assert.equal(sealQuestionnaireResponse(traversed, doctorUser).ok, false);
  assert.equal(fromQuestionnaireResponse(traversed), null);
});

test("roles fail closed outside reception and clinical care", () => {
  for (const role of ALLOWED_ROLES) assert.equal(canAccessSpikyProfile(role), true, role);
  assert.deepEqual([...SPIKY_ROLES], ALLOWED_ROLES);
  for (const role of ["lab", "pharmacist", "", "owner", undefined, null]) {
    assert.equal(canAccessSpikyProfile(role), false, String(role));
  }
  const denied = applySpikyProfileGuard({
    method: "GET",
    path: "/api/fhir/QuestionnaireResponse",
    clinicUser: { id: "lab1", name: "Lab", role: "lab" },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);

  const patientRead = applySpikyProfileGuard({
    method: "GET",
    path: "/api/fhir/Patient",
    clinicUser: { id: "lab1", name: "Lab", role: "lab" },
  });
  assert.equal(patientRead.ok, true);

  const resource = toQuestionnaireResponse(intake(), doctorUser);
  resource.author = { reference: "Practitioner/hacker" };
  const req = {
    method: "POST",
    path: "/api/fhir/QuestionnaireResponse",
    clinicUser: doctorUser,
    body: resource,
  };
  const allowed = applySpikyProfileGuard(req);
  assert.equal(allowed.ok, true);
  assert.equal(req.body.author.reference, "Practitioner/prac1");

  const pharmacist = applySpikyProfileGuard({
    method: "POST",
    path: "/fhir/QuestionnaireResponse",
    clinicUser: { id: "ph1", name: "Farmacia", role: "pharmacist" },
    body: resource,
  });
  assert.equal(pharmacist.status, 403);

  const patched = applySpikyProfileGuard({
    method: "PATCH",
    path: "/api/fhir/QuestionnaireResponse/qr1",
    clinicUser: doctorUser,
    body: resource,
  });
  assert.equal(patched.status, 400);

  const bundle = {
    resourceType: "Bundle",
    type: "transaction",
    entry: [
      {
        resource: { ...structuredClone(resource), author: { reference: "Practitioner/hacker" } },
        request: { method: "POST", url: "QuestionnaireResponse" },
      },
      {
        resource: { resourceType: "Patient", id: "pat1" },
        request: { method: "PUT", url: "Patient/pat1" },
      },
    ],
  };
  const bundleReq = {
    method: "POST",
    path: "/fhir",
    clinicUser: { id: "rec1", name: "Recepción", role: "receptionist" },
    body: bundle,
  };
  assert.equal(applySpikyProfileGuard(bundleReq).ok, true);
  assert.equal(bundleReq.body.entry[0].resource.author.reference, "Practitioner/rec1");
  assert.equal(bundleReq.body.entry[1].resource.resourceType, "Patient");

  const action = fs.readFileSync(path.join(repo, "src/lib/spiky-profile-actions.ts"), "utf8");
  const encounter = fs.readFileSync(path.join(repo, "src/lib/spiky-encounter.ts"), "utf8");
  assert.match(encounter, /canAccessSpikyProfile\(user\.role\)/);
  assert.match(action, /id: user\.id/);
  assert.match(encounter, /revalidate:\s*false/);
  assert.doesNotMatch(action, /authorId|practitionerId/);
  assert.doesNotMatch(fs.readFileSync(path.join(repo, "src/app/(clinic)/agenda/preconsulta/cita/[appointmentId]/page.tsx"), "utf8"), /revalidatePath/);
});

test("local FHIR stores QuestionnaireResponse and filters by encounter", () => {
  assert.equal(FHIR_RESOURCE_TYPES.includes("QuestionnaireResponse"), true);
  const parsed = parseFhirTarget("/api/fhir/questionnaireresponse/qr1");
  assert.equal(parsed.canonical, "QuestionnaireResponse");
  assert.equal(parsed.nonCanonical, true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "integramed-spiky-"));
  const previous = process.env.INTEGRAMED_FHIR_ROOT;
  process.env.INTEGRAMED_FHIR_ROOT = root;
  try {
    const handler = createLocalFhirHandler(root);
    const capability = handler.handleFhirRequest("GET", "/metadata", {}, undefined);
    const types = capability.body.rest[0].resource.map((item) => item.type);
    assert.equal(types.includes("QuestionnaireResponse"), true);
    assert.equal(
      capability.body.rest[0].resource[0].searchParam.some((param) => param.name === "encounter"),
      true,
    );

    function create(type, body) {
      const result = handler.handleFhirRequest("POST", `/${type}`, {}, body);
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return result.body;
    }

    create("QuestionnaireResponse", {
      resourceType: "QuestionnaireResponse",
      status: "completed",
      subject: { reference: "Patient/pat1" },
      encounter: { reference: "Encounter/enc1" },
    });
    create("QuestionnaireResponse", {
      resourceType: "QuestionnaireResponse",
      status: "in-progress",
      subject: { reference: "Patient/pat1" },
      encounter: { reference: "Encounter/enc2" },
    });
    create("Observation", {
      resourceType: "Observation",
      status: "final",
      subject: { reference: "Patient/pat1" },
      encounter: { reference: "Encounter/enc1" },
      code: { text: "nota" },
    });
    create("Composition", {
      resourceType: "Composition",
      status: "preliminary",
      type: { text: "nota" },
      subject: { reference: "Patient/pat1" },
      encounter: { reference: "Encounter/enc2" },
    });

    const byEncounter = handler.handleFhirRequest("GET", "/QuestionnaireResponse", { encounter: "Encounter/enc1" }, undefined);
    assert.equal(byEncounter.body.total, 1);
    assert.equal(byEncounter.body.entry[0].resource.encounter.reference, "Encounter/enc1");

    const bySubject = handler.handleFhirRequest("GET", "/QuestionnaireResponse", { subject: "Patient/pat1" }, undefined);
    assert.equal(bySubject.body.total, 2);

    const observations = handler.handleFhirRequest("GET", "/Observation", { encounter: "Encounter/enc1" }, undefined);
    assert.equal(observations.body.total, 1);
    const notes = handler.handleFhirRequest("GET", "/Composition", { encounter: "Encounter/enc2" }, undefined);
    assert.equal(notes.body.total, 1);
    const others = handler.handleFhirRequest("GET", "/Composition", { encounter: "Encounter/enc1" }, undefined);
    assert.equal(others.body.total, 0);
  } finally {
    if (previous === undefined) delete process.env.INTEGRAMED_FHIR_ROOT;
    else process.env.INTEGRAMED_FHIR_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const SESSION_SECRET = "s".repeat(48);
const FHIR_PROXY_SECRET = "p".repeat(48);
const fhirRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integramed-spiky-http-"));
process.env.SESSION_SECRET = SESSION_SECRET;
process.env.FHIR_PROXY_SECRET = FHIR_PROXY_SECRET;
process.env.FHIR_MODE = "local";
process.env.FHIR_PROXY_NO_LISTEN = "1";
process.env.INTEGRAMED_FHIR_ROOT = fhirRoot;
const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integramed-spiky-auth-"));
process.env.INTEGRAMED_AUTH_ROOT = authRoot;
fs.writeFileSync(
  path.join(authRoot, "accounts.json"),
  JSON.stringify({
    revision: 1,
    accounts: ["prac1", "lab1", "ph1", "doc1", "th1", "nu1", "ad1", "rec1"].map((practitionerId) => ({
      practitionerId,
      email: `${practitionerId}@clinic.test`,
      passwordChangedAt: 0,
      mustChangePassword: false,
    })),
  }),
);
delete process.env.PORT;

const { app } = await import("../server/index.js");

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });
}

function stop(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function token(role, id = "prac1") {
  return signSession({ id, name: "Ivan", login: "ivan", role }, SESSION_SECRET);
}

async function request(server, method, urlPath, { role, body, id } = {}) {
  const { port } = server.address();
  const headers = {
    "x-integramed-proxy-secret": FHIR_PROXY_SECRET,
    cookie: `integramed_session=${token(role, id)}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

test("the FHIR route enforces spiky profile roles and overwrites the author", async () => {
  const server = await listen(app);
  try {
    const labRead = await request(server, "GET", "/api/fhir/QuestionnaireResponse", { role: "lab", id: "lab1" });
    assert.equal(labRead.status, 403);

    const pharmacistWrite = await request(server, "POST", "/api/fhir/QuestionnaireResponse", {
      role: "pharmacist",
      id: "ph1",
      body: { resourceType: "QuestionnaireResponse" },
    });
    assert.equal(pharmacistWrite.status, 403);

    const labPatients = await request(server, "GET", "/api/fhir/Patient", { role: "lab", id: "lab1" });
    assert.equal(labPatients.status, 200);

    const forged = toQuestionnaireResponse(
      intake({ sensory: { strengths: "Me ayuda el silencio" } }, { patientId: "pat9", encounterId: "enc9" }),
      doctorUser,
    );
    forged.author = { reference: "Practitioner/hacker", display: "Hacker" };
    const created = await request(server, "POST", "/api/fhir/QuestionnaireResponse", {
      role: "doctor",
      body: forged,
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.author.reference, "Practitioner/prac1");
    assert.equal(created.json.author.display, "Ivan");
    assert.notEqual(created.json.author.reference, "Practitioner/hacker");

    const listed = await request(server, "GET", "/api/fhir/QuestionnaireResponse?encounter=Encounter/enc9", {
      role: "therapist",
      id: "th1",
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.total, 1);
    assert.equal(listed.json.entry[0].resource.author.reference, "Practitioner/prac1");

    const other = await request(server, "GET", "/api/fhir/QuestionnaireResponse?encounter=Encounter/enc-other", {
      role: "nurse",
      id: "nu1",
    });
    assert.equal(other.json.total, 0);

    const invalid = await request(server, "POST", "/api/fhir/QuestionnaireResponse", {
      role: "admin",
      id: "ad1",
      body: {
        ...forged,
        subject: { reference: "Patient/../secret" },
      },
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.json.issue[0].diagnostics, /perfil/i);
  } finally {
    await stop(server);
    fs.rmSync(fhirRoot, { recursive: true, force: true });
  }
});
