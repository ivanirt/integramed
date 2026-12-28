import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { signSession } from "../server/sessionAuth.js";
import { withSession } from "../src/lib/session.ts";
import { upsertStaff } from "../src/lib/staff.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_SECRET = "s".repeat(48);
const FHIR_PROXY_SECRET = "p".repeat(48);
const ROLES = ["doctor", "therapist", "nurse", "receptionist", "lab", "pharmacist"];

const fhirRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integramed-role-fhir-"));
const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integramed-role-auth-"));
process.env.SESSION_SECRET = SESSION_SECRET;
process.env.FHIR_PROXY_SECRET = FHIR_PROXY_SECRET;
process.env.FHIR_MODE = "local";
process.env.FHIR_PROXY_NO_LISTEN = "1";
process.env.INTEGRAMED_FHIR_ROOT = fhirRoot;
process.env.INTEGRAMED_AUTH_ROOT = authRoot;
process.env.INTEGRAMED_ACTION_TEST = "1";
process.env.NODE_ENV = "development";
fs.writeFileSync(
  path.join(authRoot, "accounts.json"),
  JSON.stringify({
    revision: 1,
    accounts: ["prac-admin", ...ROLES.map((role) => `prac-${role}`)].map((practitionerId) => ({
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

function token(role, id) {
  return signSession({ id, name: "Prueba", login: role, role, pwdAt: Date.now() }, SESSION_SECRET);
}

async function request(server, method, urlPath, { role, id, body } = {}) {
  const { port } = server.address();
  const headers = {
    "x-integramed-proxy-secret": FHIR_PROXY_SECRET,
    cookie: `integramed_session=${token(role, id)}`,
  };
  if (body !== undefined) headers["content-type"] = "application/fhir+json";
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

function roleBody(id, practitionerId, code) {
  return {
    resourceType: "PractitionerRole",
    id,
    active: true,
    practitioner: { reference: `Practitioner/${practitionerId}` },
    code: [{ coding: [{ system: "https://integramed.app/fhir/role", code }] }],
  };
}

test("non-admin roles cannot write PractitionerRole and admin still can", async () => {
  const server = await listen(app);
  try {
    const seeded = await request(server, "PUT", "/api/fhir/PractitionerRole/role-keep", {
      role: "admin",
      id: "prac-admin",
      body: roleBody("role-keep", "prac-therapist", "therapist"),
    });
    assert.equal(seeded.status === 200 || seeded.status === 201, true, seeded.text);

    for (const role of ROLES) {
      const id = `prac-${role}`;
      const created = await request(server, "POST", "/api/fhir/PractitionerRole", {
        role,
        id,
        body: roleBody(`role-${role}`, id, "admin"),
      });
      assert.equal(created.status, 403, `${role} POST`);

      const updated = await request(server, "PUT", "/api/fhir/PractitionerRole/role-keep", {
        role,
        id,
        body: roleBody("role-keep", "prac-therapist", "admin"),
      });
      assert.equal(updated.status, 403, `${role} PUT`);

      const lower = await request(server, "PUT", "/fhir/practitionerrole/role-keep", {
        role,
        id,
        body: roleBody("role-keep", "prac-therapist", "admin"),
      });
      assert.equal(lower.status, 403, `${role} lowercase PUT`);

      const removed = await request(server, "DELETE", "/api/fhir/PractitionerRole/role-keep", {
        role,
        id,
      });
      assert.equal(removed.status, 403, `${role} DELETE`);

      const bundle = await request(server, "POST", "/fhir", {
        role,
        id,
        body: {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "PractitionerRole/role-keep" },
              resource: roleBody("role-keep", "prac-therapist", "admin"),
            },
          ],
        },
      });
      assert.equal(bundle.status, 403, `${role} bundle`);
    }

    const kept = await request(server, "GET", "/api/fhir/PractitionerRole/role-keep", {
      role: "admin",
      id: "prac-admin",
    });
    assert.equal(kept.status, 200);
    assert.equal(kept.json.code[0].coding[0].code, "therapist");

    const missing = await request(server, "GET", "/api/fhir/PractitionerRole/role-doctor", {
      role: "admin",
      id: "prac-admin",
    });
    assert.equal(missing.status, 404);

    const adminCreate = await request(server, "POST", "/api/fhir/PractitionerRole", {
      role: "admin",
      id: "prac-admin",
      body: roleBody("role-admin-new", "prac-admin", "admin"),
    });
    assert.equal(adminCreate.status, 201);
    const adminDelete = await request(server, "DELETE", "/api/fhir/PractitionerRole/role-admin-new", {
      role: "admin",
      id: "prac-admin",
    });
    assert.equal(adminDelete.status, 204);
  } finally {
    await stop(server);
  }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test("practitioner search returns only that practitioner and upsertStaff leaves other roles alone", { timeout: 60_000 }, async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "integramed-upsert-"));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  process.env.FHIR_PROXY_URL = origin;
  process.env.INTEGRAMED_FHIR_ROOT = path.join(dataRoot, "fhir");
  process.env.INTEGRAMED_AUTH_ROOT = path.join(dataRoot, "auth");
  fs.mkdirSync(process.env.INTEGRAMED_AUTH_ROOT, { recursive: true });
  fs.writeFileSync(
    path.join(process.env.INTEGRAMED_AUTH_ROOT, "accounts.json"),
    JSON.stringify({
      revision: 1,
      accounts: [{ practitionerId: "prac-admin", email: "prac-admin@clinic.test", passwordChangedAt: 0, mustChangePassword: false }],
    }),
  );
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: repo,
    env: { ...process.env, FHIR_PROXY_PORT: String(port), FHIR_PROXY_NO_LISTEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (chunk) => {
    log += chunk.toString();
  });
  child.stdout.on("data", (chunk) => {
    log += chunk.toString();
  });
  const headers = {
    cookie: `integramed_session=${token("admin", "prac-admin")}`,
    "x-integramed-proxy-secret": FHIR_PROXY_SECRET,
    "content-type": "application/fhir+json",
  };
  try {
    const started = Date.now();
    let ready = false;
    while (Date.now() - started < 20_000) {
      try {
        const res = await fetch(`${origin}/api/health`, { headers });
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        /* still booting */
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, log.slice(-1000));

    for (const [id, practitionerId, code] of [
      ["role-therapist", "prac-therapist", "therapist"],
      ["role-bare", "prac-bare", "nurse"],
    ]) {
      const res = await fetch(`${origin}/api/fhir/PractitionerRole/${id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(roleBody(id, practitionerId, code)),
      });
      assert.equal(res.status === 200 || res.status === 201, true);
    }

    const byRef = await fetch(`${origin}/api/fhir/PractitionerRole?practitioner=${encodeURIComponent("Practitioner/prac-therapist")}`, { headers });
    const byRefBody = await byRef.json();
    assert.deepEqual((byRefBody.entry || []).map((entry) => entry.resource.id), ["role-therapist"]);

    const byBare = await fetch(`${origin}/api/fhir/PractitionerRole?practitioner=prac-bare`, { headers });
    const byBareBody = await byBare.json();
    assert.deepEqual((byBareBody.entry || []).map((entry) => entry.resource.id), ["role-bare"]);

    const saved = await withSession(
      { id: "prac-admin", name: "Admin", login: "admin", role: "admin" },
      () =>
        upsertStaff({
          given: "Lab",
          family: "Nuevo",
          login: "lab-nuevo",
          email: "lab-nuevo@clinic.test",
          roles: ["lab"],
        }),
    );
    assert.ok(saved.id);

    const therapist = await fetch(`${origin}/api/fhir/PractitionerRole/role-therapist`, { headers });
    const therapistBody = await therapist.json();
    assert.equal(therapistBody.code[0].coding[0].code, "therapist");

    const created = await fetch(
      `${origin}/api/fhir/PractitionerRole?practitioner=${encodeURIComponent(`Practitioner/${saved.id}`)}`,
      { headers },
    );
    const createdBody = await created.json();
    assert.equal(createdBody.entry.length, 1);
    assert.equal(createdBody.entry[0].resource.code[0].coding[0].code, "lab");
    assert.equal(createdBody.entry[0].resource.practitioner.reference, `Practitioner/${saved.id}`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
