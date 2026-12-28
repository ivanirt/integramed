import { isTransactionBundle, parseBundleEntry, parseFhirTarget } from '../src/lib/fhir-path.js';
import { authorizeAction } from '../src/lib/action-roles.js';
import { sealQuestionnaireResponse } from '../src/lib/spiky-profile.js';

function canUseQuestionnaire(role) {
  return authorizeAction('questionnaireResponse', role) === 'ok';
}

const DENIED = 'Este rol no puede ver ni registrar el perfil irregular.';

function isQuestionnaire(parsed) {
  return Boolean(
    parsed?.ok &&
    parsed.kind === 'type' &&
    String(parsed.type || '').toLowerCase() === 'questionnaireresponse'
  );
}

function deny(status, error) {
  return { ok: false, status, error };
}

function sealWrite(resource, user) {
  if (!canUseQuestionnaire(user?.role)) return deny(403, DENIED);
  const sealed = sealQuestionnaireResponse(resource, user);
  if (!sealed.ok) return deny(400, sealed.error);
  return { ok: true, resource: sealed.resource };
}

/**
 * QuestionnaireResponse is the pre-consultation profile.
 * Reads and writes fail closed for roles outside the clinical intake set.
 * The author is always the signed-in practitioner.
 */
export function applySpikyProfileGuard(req) {
  const method = String(req?.method || 'GET').toUpperCase();
  const user = req?.clinicUser || null;

  if (isTransactionBundle(req?.body)) {
    for (const entry of req.body.entry) {
      const parsed = parseBundleEntry(entry);
      if (!parsed.ok || !isQuestionnaire(parsed.parsed)) continue;
      if (!canUseQuestionnaire(user?.role)) return deny(403, DENIED);
      if (parsed.method === 'GET' || parsed.method === 'HEAD' || parsed.method === 'DELETE') continue;
      if (parsed.method === 'PATCH') {
        return deny(400, 'QuestionnaireResponse no acepta PATCH. Envía el recurso completo.');
      }
      const sealed = sealWrite(entry.resource, user);
      if (!sealed.ok) return sealed;
      entry.resource = sealed.resource;
    }
    return { ok: true };
  }

  const parsed = parseFhirTarget(req?.path);
  if (!isQuestionnaire(parsed)) return { ok: true };
  if (!canUseQuestionnaire(user?.role)) return deny(403, DENIED);
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE') return { ok: true };
  if (method === 'PATCH') {
    return deny(400, 'QuestionnaireResponse no acepta PATCH. Envía el recurso completo.');
  }
  const sealed = sealWrite(req.body, user);
  if (!sealed.ok) return sealed;
  req.body = sealed.resource;
  return { ok: true };
}
