import assert from "node:assert/strict";
import test from "node:test";
import { isRedirectError } from "next/dist/client/components/redirect-error.js";
import { withSession } from "../src/lib/session.ts";
import { createPatientAction } from "../src/lib/actions.ts";
import { enforceAction } from "../src/lib/enforce-action.ts";

process.env.SESSION_SECRET = `s${"e".repeat(47)}`;
process.env.INTEGRAMED_ACTION_TEST = "1";
process.env.NODE_ENV = "development";

function redirectTo(err) {
  return isRedirectError(err) ? String(err.digest || "") : "";
}

test("a must-change session can change the password and cannot run another action", async () => {
  const actor = { id: "prac-doc", name: "Ada", login: "ada", role: "doctor", mustChangePassword: true };
  await assert.rejects(
    () => withSession(actor, () => createPatientAction(new FormData())),
    (err) => redirectTo(err).includes("/cuenta/contrasena"),
  );

  const allowed = await withSession(actor, () => enforceAction("changePasswordAction"));
  assert.equal(allowed.id, "prac-doc");
  assert.equal(allowed.mustChangePassword, true);
});
