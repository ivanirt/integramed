import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { signSession } from "../server/sessionAuth.js";

const SESSION_SECRET = "s".repeat(48);
const FHIR_PROXY_SECRET = "p".repeat(48);

process.env.SESSION_SECRET = SESSION_SECRET;
process.env.FHIR_PROXY_SECRET = FHIR_PROXY_SECRET;
process.env.FHIR_MODE = "local";
process.env.FHIR_PROXY_NO_LISTEN = "1";
process.env.CLINICAL_AI_KEY = "";
process.env.CLINICAL_AI_BASE = "https://openrouter.ai/api/v1";
const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integramed-auth-"));
process.env.INTEGRAMED_AUTH_ROOT = authRoot;
fs.writeFileSync(
  path.join(authRoot, "accounts.json"),
  JSON.stringify({
    revision: 1,
    accounts: [{ practitionerId: "prac-1", email: "prac-1@clinic.test", passwordChangedAt: 0, mustChangePassword: false }],
  }),
);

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

async function request(server, method, path, { token, secret, body, headers = {} } = {}) {
  const { port } = server.address();
  const reqHeaders = { ...headers };
  if (secret) reqHeaders["x-integramed-proxy-secret"] = secret;
  if (token) reqHeaders.cookie = `integramed_session=${token}`;
  if (body !== undefined) reqHeaders["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
}

const doctor = () =>
  signSession({ id: "prac-1", name: "Ivan", login: "ivan", role: "doctor" }, SESSION_SECRET);
const admin = () =>
  signSession({ id: "prac-1", name: "Ivan", login: "ivan", role: "admin" }, SESSION_SECRET);

test("PHI and config routes reject missing and forged sessions", async () => {
  const server = await listen(app);
  try {
    const open = await request(server, "GET", "/api/fhir/Patient");
    assert.equal(open.status, 401);

    const forged = await request(server, "GET", "/api/fhir/Patient", {
      token: "forged.payload",
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(forged.status, 401);

    const noSecret = await request(server, "GET", "/api/fhir/Patient", { token: doctor() });
    assert.equal(noSecret.status, 401);

    const fhir = await request(server, "GET", "/fhir/metadata", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(fhir.status, 200);

    const config = await request(server, "POST", "/api/config", {
      body: { fhirBaseUrl: "http://127.0.0.1:9", fhirAuthToken: "stolen", fhirMode: "proxy" },
    });
    assert.equal(config.status, 401);

    const configDoctor = await request(server, "POST", "/api/config", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: { fhirBaseUrl: "http://169.254.169.254/", fhirAuthToken: "stolen", fhirMode: "proxy" },
    });
    assert.equal(configDoctor.status, 403);
    assert.equal(configDoctor.text.includes("FHIR_AUTH_TOKEN"), false);
    assert.equal(configDoctor.text.includes("FHIR_BASE_URL"), false);

    const healthDoctor = await request(server, "GET", "/api/health", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(healthDoctor.status, 403);
    assert.equal(healthDoctor.text.includes("serverUrl"), false);
    assert.equal(healthDoctor.text.includes("patientCount"), false);

    for (const variantPath of ["/API/health", "/api/health/"]) {
      const variant = await request(server, "GET", variantPath, {
        token: doctor(),
        secret: FHIR_PROXY_SECRET,
      });
      assert.notEqual(variant.status, 200, variantPath);
      assert.equal(variant.text.includes("patientCount"), false, variantPath);
      assert.equal(variant.text.includes("serverUrl"), false, variantPath);
    }

    const vaultStatus = await request(server, "GET", "/api/ai/vault-status", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.notEqual(vaultStatus.status, 200);
    assert.equal(vaultStatus.text.includes("vault-es"), false);
    assert.equal(vaultStatus.text.includes("vault-en"), false);
    assert.equal(/\/(workspace|home|app|Users)\//.test(vaultStatus.text), false);
    const vaultAdmin = await request(server, "GET", "/api/ai/vault-status", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.notEqual(vaultAdmin.status, 200);
    assert.equal(vaultAdmin.text.includes("vault-es"), false);
    assert.equal(/\/(workspace|home|app|Users)\//.test(vaultAdmin.text), false);

    const healthAdmin = await request(server, "GET", "/api/health", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(healthAdmin.status, 200);
    assert.match(healthAdmin.text, /"status"/);

    const configAdmin = await request(server, "POST", "/api/config", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
      body: { fhirBaseUrl: "http://169.254.169.254/", fhirAuthToken: "stolen", fhirMode: "proxy" },
    });
    assert.equal(configAdmin.status, 405);
  } finally {
    await stop(server);
  }
});

test("vault relink rejects traversal and non-admin writes", async () => {
  const server = await listen(app);
  try {
    const doctorWrite = await request(server, "POST", "/api/vault/relink", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: { language: "es", suggestions: [{ file: "../secret.md", phrase: "x", target: "y" }] },
    });
    assert.equal(doctorWrite.status, 403);

    const traversal = await request(server, "POST", "/api/vault/relink", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
      body: {
        language: "es",
        suggestions: [{ file: "../../etc/passwd", phrase: "x", target: "y" }],
      },
    });
    assert.equal(traversal.status, 400);
  } finally {
    await stop(server);
  }
});

test("non-admin sessions cannot write Practitioner resources", async () => {
  const server = await listen(app);
  try {
    const denied = await request(server, "PUT", "/api/fhir/Practitioner/prac-sec", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: {
        resourceType: "Practitioner",
        id: "prac-sec",
        telecom: [{ system: "email", value: "attacker@evil.test" }],
      },
    });
    assert.equal(denied.status, 403);

    const bundle = await request(server, "POST", "/fhir", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Practitioner/prac-sec" },
            resource: { resourceType: "Practitioner", id: "prac-sec" },
          },
        ],
      },
    });
    assert.equal(bundle.status, 403);

    const missing = await request(server, "GET", "/api/fhir/Practitioner/prac-sec", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(missing.status, 404);

    const created = await request(server, "POST", "/api/fhir/Practitioner", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
      body: { resourceType: "Practitioner", id: "prac-sec", active: true },
    });
    assert.equal(created.status, 201);

    const removed = await request(server, "DELETE", "/api/fhir/Practitioner/prac-sec", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(removed.status, 204);

    const patient = await request(server, "POST", "/api/fhir/Patient", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: { resourceType: "Patient", id: "pat-sec", active: true },
    });
    assert.equal(patient.status, 201);
    const dropPatient = await request(server, "DELETE", "/api/fhir/Patient/pat-sec", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(dropPatient.status, 204);
  } finally {
    await stop(server);
  }
});

test("practitioner write bypasses are rejected for non-admin sessions", async () => {
  const server = await listen(app);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const id = "prac-bypass";
  const canonicalFile = path.join(root, "data", "fhir", "Practitioner", `${id}.json`);
  const lowerFile = path.join(root, "data", "fhir", "practitioner", `${id}.json`);
  const bundle = (url, method = "DELETE") => ({
    resourceType: "Bundle",
    type: "transaction",
    entry: [{ request: { method, url } }],
  });
  try {
    const created = await request(server, "POST", "/api/fhir/Practitioner", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
      body: { resourceType: "Practitioner", id, active: true },
    });
    assert.equal(created.status, 201);
    assert.equal(fs.existsSync(canonicalFile), true);

    const cases = [
      bundle(`fhir/Practitioner/${id}`),
      bundle(`https://example.com/Practitioner/${id}`),
      bundle(`./Practitioner/${id}`),
      bundle(`Practitioner/${id}`),
      bundle(`//evil.example/Practitioner/${id}`),
      bundle(`%2F%2Fevil.example/Practitioner/${id}`),
    ];
    for (const body of cases) {
      const denied = await request(server, "POST", "/fhir", {
        token: doctor(),
        secret: FHIR_PROXY_SECRET,
        body,
      });
      assert.equal(denied.status, 403, body.entry[0].request.url);
      assert.equal(fs.existsSync(canonicalFile), true);
    }

    const batch = await request(server, "POST", "/fhir", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: { ...bundle(`Practitioner/${id}`), type: "batch" },
    });
    assert.equal(batch.status, 403);

    const unparsed = await request(server, "POST", "/fhir", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: bundle("%%%"),
    });
    assert.equal(unparsed.status, 403);
    const adminUnparsed = await request(server, "POST", "/fhir", {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
      body: bundle("%%%"),
    });
    assert.equal(adminUnparsed.status, 400);
    assert.equal(fs.existsSync(canonicalFile), true);

    const lowerDoctor = await request(server, "PUT", `/api/fhir/practitioner/${id}`, {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      body: { resourceType: "Practitioner", id, active: false },
    });
    assert.equal(lowerDoctor.status, 403);
    const lowerAdmin = await request(server, "PUT", `/api/fhir/practitioner/${id}`, {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
      body: { resourceType: "Practitioner", id, active: false },
    });
    assert.equal(lowerAdmin.status, 404);
    assert.equal(fs.existsSync(lowerFile), false);
    assert.equal(fs.existsSync(canonicalFile), true);

    const overrideGet = await request(server, "GET", `/api/fhir/Practitioner/${id}`, {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      headers: { "x-http-method-override": "DELETE" },
    });
    assert.equal(overrideGet.status, 200);
    const overridePut = await request(server, "PUT", `/api/fhir/Practitioner/${id}`, {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      headers: { "x-http-method-override": "GET" },
      body: { resourceType: "Practitioner", id, active: false },
    });
    assert.equal(overridePut.status, 403);
    const stillThere = await request(server, "GET", `/api/fhir/Practitioner/${id}`, {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
    });
    assert.equal(stillThere.status, 200);
    assert.match(stillThere.text, /"active":\s*true/);
    assert.match(stillThere.text, /"versionId":\s*"1"/);
  } finally {
    await request(server, "DELETE", `/api/fhir/Practitioner/${id}`, {
      token: admin(),
      secret: FHIR_PROXY_SECRET,
    });
    fs.rmSync(lowerFile, { force: true });
    await stop(server);
  }
});

test("staff-lookup rejects pipes and control characters", async () => {
  const server = await listen(app);
  try {
    const headers = {
      token: undefined,
      secret: FHIR_PROXY_SECRET,
    };
    const pipe = await request(server, "POST", "/api/internal/staff-lookup", {
      ...headers,
      body: { q: "ivan|admin@clinic.test" },
    });
    assert.equal(pipe.status, 400);
    const control = await request(server, "POST", "/api/internal/staff-lookup", {
      ...headers,
      body: { q: "ivan\n@clinic.test" },
    });
    assert.equal(control.status, 400);
    const login = await request(server, "POST", "/api/internal/staff-lookup", {
      ...headers,
      body: { q: "ivan" },
    });
    assert.equal(login.status, 404);
  } finally {
    await stop(server);
  }
});

test("consult ignores caller key and base URL", async () => {
  let hits = 0;
  const attacker = await listen((req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "pwned" } }] }));
  });
  const server = await listen(app);
  const { port } = attacker.address();
  const previousKey = process.env.CLINICAL_AI_KEY;
  const previousBase = process.env.CLINICAL_AI_BASE;
  process.env.CLINICAL_AI_KEY = "server-key";
  process.env.CLINICAL_AI_BASE = `https://127.0.0.1:${port}/v1`;
  try {
    const res = await request(server, "POST", "/api/ai/consult", {
      token: doctor(),
      secret: FHIR_PROXY_SECRET,
      headers: {
        "x-ai-key": "caller-key",
        "x-ai-base-url": `http://127.0.0.1:${port}/v1`,
      },
      body: { diagnosis: "cefalea", language: "es" },
    });
    assert.equal(res.status, 500);
    assert.equal(hits, 0);
    assert.match(res.text, /no está permitido/);

    const pharmacist = signSession(
      { id: "prac-1", name: "Ivan", login: "ivan", role: "pharmacist" },
      SESSION_SECRET,
    );
    const lower = await request(server, "POST", "/api/ai/consult", {
      token: pharmacist,
      secret: FHIR_PROXY_SECRET,
      body: { diagnosis: "cefalea", language: "es" },
    });
    assert.equal(lower.status, 403);
    assert.equal(hits, 0);
  } finally {
    process.env.CLINICAL_AI_KEY = previousKey;
    process.env.CLINICAL_AI_BASE = previousBase;
    await stop(server);
    await stop(attacker);
  }
});
