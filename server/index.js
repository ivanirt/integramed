import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import tls from 'node:tls';
import { fileURLToPath } from 'url';
import { isAcceptableSecret, proxySecretOk, requireClinicAccess } from './sessionAuth.js';
import { findAuthStaff } from './staffLookup.js';
import { isAuthLookupQuery } from '../src/lib/auth-query.js';
import { resolveAiBaseUrl } from './aiAllowlist.js';
import { loadLanguageVaultNotes, rankVaultNotes, excerptForPrompt, resolveVaultPath, normalizeVaultLanguage } from './clinicalVault.js';
import { fhirModeIsLocal } from '../src/lib/fhir-mode.js';
import { registerVaultRoutes } from './vaultRoutes.js';
import { loadVaultSourceSettings, noteIsEnabled } from './vaultSettings.js';
import { noteUsesSources } from './vaultSourceTags.js';
import { createLocalFhirHandler, sendFhirResult } from './localFhir.js';
import { applySpikyProfileGuard } from './spikyProfileGuard.js';
import { parseFhirTarget } from '../src/lib/fhir-path.js';
import { defaultAuthStorageRoot } from '../src/lib/auth-root.js';
import { assertFhirRootWritable, defaultFhirStorageRoot } from '../src/lib/fhir-root.js';
import { logAccountsMissingFromStore, readAccountEntries } from '../src/lib/missing-practitioner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '../.env') });

function applySystemCaStore() {
  try {
    if (typeof tls.setDefaultCACertificates === 'function' && typeof tls.getCACertificates === 'function') {
      tls.setDefaultCACertificates([
        ...tls.getCACertificates('default'),
        ...tls.getCACertificates('system')
      ]);
      console.log('[FHIR Proxy] TLS: using Node default CAs plus the OS certificate store');
    }
  } catch (err) {
    console.warn('[FHIR Proxy] Could not load OS certificate store:', err.message);
  }
}

applySystemCaStore();

async function fetchFhirWithRetry(url, options, attempts = 3) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fetch(url, options);
    } catch (err) {
      lastError = err;
      const code = err?.cause?.code || err?.code || '';
      const retryable = String(code).includes('TIMEOUT') || String(err?.message || '').includes('fetch failed');
      if (!retryable || i === attempts - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 800 * (i + 1)));
    }
  }
  throw lastError;
}

function describeFetchError(err) {
  const cause = err?.cause;
  const parts = [err?.message, cause?.code, cause?.message].filter(Boolean);
  return [...new Set(parts)].join(' — ');
}

const app = express();
const HOST = '127.0.0.1';

// Loopback FHIR proxy port. This is not the public Next.js port (3000) and it
// does not follow PORT: Dokploy may set PORT for the published service, and
// older images used PORT=3001 for this proxy. Either value must not move the
// listener or collide with Next.
export function proxyListenPort(env = process.env) {
  const raw = env.FHIR_PROXY_PORT;
  if (raw == null || String(raw).trim() === '') return 3001;
  const port = Number(String(raw).trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

const PORT = proxyListenPort();

app.use(express.json({
  type: ['application/json', 'application/fhir+json', 'application/*+json'],
  limit: '10mb'
}));

// Config
let FHIR_BASE_URL = process.env.FHIR_BASE_URL || '';
let FHIR_AUTH_TOKEN = process.env.FHIR_AUTH_TOKEN || '';
let FHIR_MODE = fhirModeIsLocal() ? 'local' : 'proxy';

const PROJECT_ROOT = path.join(__dirname, '..');
const DATA_ROOT = process.env.INTEGRAMED_DATA_ROOT
  ? path.resolve(process.env.INTEGRAMED_DATA_ROOT)
  : PROJECT_ROOT;
const LOCAL_FHIR_PUBLIC = `http://127.0.0.1:${PORT || 3001}/fhir`;
const localFhir = createLocalFhirHandler(DATA_ROOT, { publicBaseUrl: LOCAL_FHIR_PUBLIC });

function isLocalFhirMode() {
  return FHIR_MODE === 'local';
}

function bundleResources(data) {
  if (!data) return [];
  if (data.resourceType === 'Bundle') {
    return (data.entry || []).map((item) => item?.resource).filter(Boolean);
  }
  if (data.resourceType) return [data];
  return [];
}

async function remoteSearch(relativePath) {
  if (!FHIR_BASE_URL || !FHIR_AUTH_TOKEN) {
    throw new Error('FHIR_BASE_URL and FHIR_AUTH_TOKEN must be configured on the proxy server.');
  }
  const targetUrl = `${FHIR_BASE_URL.replace(/\/$/, '')}/${relativePath}`;
  const response = await fetchFhirWithRetry(targetUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${FHIR_AUTH_TOKEN}`,
      Accept: 'application/fhir+json, application/json'
    }
  });
  if (!response.ok) return [];
  return bundleResources(await response.json());
}

// Pre-auth identity lookup. The proxy secret is required. A session is not.
// Clinical routes stay behind requireClinicAccess and still need both.
app.post('/api/internal/staff-lookup', async (req, res) => {
  if (!proxySecretOk(req)) return res.status(401).json({ error: 'No autorizado' });
  const rawQuery = String(req.body?.q ?? '');
  if (!isAuthLookupQuery(rawQuery)) return res.status(400).json({ error: 'Consulta inválida' });
  const q = rawQuery.trim();
  try {
    let practitioners = [];
    let roles = [];
    if (isLocalFhirMode()) {
      practitioners = localFhir.store.listType('Practitioner');
      roles = localFhir.store.listType('PractitionerRole');
    } else {
      const encoded = encodeURIComponent(q);
      const [byLogin, byEmail] = await Promise.all([
        remoteSearch(`Practitioner?identifier=${encodeURIComponent(`https://integramed.app/fhir/login|${q}`)}&_count=20`),
        remoteSearch(`Practitioner?email=${encoded}&_count=20`)
      ]);
      const seen = new Set();
      practitioners = [...byLogin, ...byEmail].filter((item) => {
        if (!item?.id || seen.has(item.id)) return false;
        seen.add(item.id);
        return item.resourceType === 'Practitioner';
      });
      const roleLists = await Promise.all(
        practitioners.map((item) => remoteSearch(`PractitionerRole?practitioner=${encodeURIComponent(`Practitioner/${item.id}`)}&_count=20`))
      );
      roles = roleLists.flat();
    }
    const staff = findAuthStaff(practitioners, roles, q);
    if (!staff) return res.status(404).json({ error: 'No encontrado' });
    return res.json(staff);
  } catch (err) {
    console.error('[staff-lookup]', err instanceof Error ? err.message : 'failed');
    return res.status(503).json({ error: 'No se pudo consultar el personal' });
  }
});

// Liveness for the Docker HEALTHCHECK and other unauthenticated probes.
// No cookie, no proxy secret, and no call to the upstream FHIR server.
// FHIR status stays on GET /api/health, behind requireClinicAccess.
app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});

app.use(requireClinicAccess);

console.log(`[FHIR] Mode: ${FHIR_MODE}${isLocalFhirMode() ? ` (${LOCAL_FHIR_PUBLIC})` : FHIR_BASE_URL ? ` → ${FHIR_BASE_URL}` : ''}`);
console.log(`[Clinical AI] Vault ES: ${resolveVaultPath('es', PROJECT_ROOT)}`);
console.log(`[Clinical AI] Vault EN: ${resolveVaultPath('en', PROJECT_ROOT)}`);

// Health check and status endpoint
app.get('/api/health', async (req, res) => {
  if (isLocalFhirMode()) {
    const patientCount = localFhir.patientCount();
    return res.json({
      status: 'connected',
      mode: 'local',
      message: 'IntegraMed FHIR R4 (local) connected',
      patientCount,
      serverUrl: LOCAL_FHIR_PUBLIC,
      hasToken: false
    });
  }

  const isConfigured = Boolean(FHIR_BASE_URL && FHIR_AUTH_TOKEN);
  let liveStatus = 'disconnected';
  let message = '';
  let patientCount = null;

  if (isConfigured) {
    try {
      const testRes = await fetchFhirWithRetry(`${FHIR_BASE_URL.replace(/\/$/, '')}/Patient?_summary=count`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${FHIR_AUTH_TOKEN}`,
          'Accept': 'application/fhir+json, application/json'
        }
      });

      if (testRes.ok) {
        const data = await testRes.json();
        liveStatus = 'connected';
        patientCount = data.total ?? (data.entry ? data.entry.length : 0);
        message = 'FHIR R4 Server Connected';
      } else {
        liveStatus = 'auth_error';
        message = `Server returned status ${testRes.status}: ${testRes.statusText}`;
      }
    } catch (err) {
      liveStatus = 'unreachable';
      message = describeFetchError(err) || 'Failed to reach FHIR Server';
      console.error('[FHIR Proxy] Health check failed:', message);
    }
  } else {
    message = 'FHIR Base URL or Bearer Token missing in environment';
  }

  res.json({
    status: liveStatus,
    mode: FHIR_MODE,
    message,
    patientCount,
    serverUrl: FHIR_BASE_URL ? FHIR_BASE_URL.replace(/\/$/, '') : null,
    hasToken: Boolean(FHIR_AUTH_TOKEN)
  });
});

app.all('/api/config', (req, res) => {
  res.status(405).json({
    error: 'La configuración FHIR solo se cambia con variables de entorno (FHIR_MODE, FHIR_BASE_URL, FHIR_AUTH_TOKEN).'
  });
});

app.get('/api/ai/vault-status', (req, res) => {
  const language = normalizeVaultLanguage(req.query?.language);
  const vaultPath = resolveVaultPath(language, PROJECT_ROOT);
  try {
    const notes = loadLanguageVaultNotes(language, PROJECT_ROOT);
    res.json({
      exists: notes.length > 0,
      noteCount: notes.length,
      path: vaultPath,
      language
    });
  } catch (err) {
    res.status(500).json({ exists: false, noteCount: 0, error: err.message, path: vaultPath, language });
  }
});

app.post('/api/ai/consult', async (req, res) => {
  const apiKey = String(process.env.CLINICAL_AI_KEY || process.env.OPENROUTER_API_KEY || '').trim();
  const model = String(process.env.CLINICAL_AI_MODEL || 'openai/gpt-4o').trim();
  let baseUrl;
  try {
    baseUrl = resolveAiBaseUrl(process.env.CLINICAL_AI_BASE || 'https://openrouter.ai/api/v1');
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }

  if (!apiKey) {
    return res.status(400).json({ error: 'Configura CLINICAL_AI_KEY en el entorno del servidor.' });
  }

  const diagnosis = req.body?.diagnosis;
  const codedDiagnosis = Array.isArray(diagnosis)
    ? diagnosis.map((item) => (typeof item === 'string' ? item : `${item.code || ''} ${item.label || ''}`)).join(' ')
    : String(diagnosis || '');
  const freeTextDiagnosis = String(req.body?.diagnosisFreeText || '').trim();
  const diagnosisText = [codedDiagnosis, freeTextDiagnosis].filter((part) => String(part).trim()).join('\n');
  const language = normalizeVaultLanguage(req.body?.language || req.headers['x-ui-language']);
  const question = String(req.body?.question || '').trim();
  const modalities = req.body?.modalities || [];

  if (!diagnosisText.trim()) {
    return res.status(400).json({ error: 'Indica un diagnóstico (código o texto libre) antes de consultar la IA.' });
  }

  let notes = [];
  try {
    notes = loadLanguageVaultNotes(language, PROJECT_ROOT);
  } catch (err) {
    return res.status(500).json({ error: `No se pudo leer el vault: ${err.message}` });
  }

  if (!notes.length) {
    return res.status(404).json({
      error: language === 'en'
        ? `The ${language} vault is empty. Copy notes into vault-${language}/ (or set CLINICAL_VAULT_EN_PATH / CLINICAL_VAULT_ES_PATH).`
        : `El vault ${language} está vacío. Copia notas .md a vault-${language}/ (o define CLINICAL_VAULT_EN_PATH / CLINICAL_VAULT_ES_PATH).`
    });
  }

  const disabled = loadVaultSourceSettings(PROJECT_ROOT)[language]?.disabled || [];
  const requestedIds = Array.isArray(req.body?.sourceIds) ? req.body.sourceIds.filter(Boolean) : [];
  const considered = requestedIds.length
    ? notes.filter((note) => noteUsesSources(note, requestedIds))
    : notes.filter((note) => noteIsEnabled(note, disabled));
  const ranked = rankVaultNotes(considered, diagnosisText, modalities, 5);
  const sources = ranked.map((note) => ({
    file: note.file,
    title: note.title,
    excerpt: excerptForPrompt(note, 900)
  }));

  const contextBlock = sources.length
    ? sources.map((src, idx) => `[${idx + 1}] ${src.file}\n${src.excerpt}`).join('\n\n')
    : (language === 'en'
      ? '(No vault notes matched this diagnosis and the active modalities.)'
      : '(No hay notas del vault con coincidencia para este diagnóstico y las modalidades activas.)');

  const systemPrompt = language === 'en'
    ? [
      'You are a clinical support assistant for a physician. You are not a prescriber.',
      'The physician’s configured language is English. Write the ENTIRE answer in English: recommendations, explanations, headings, and caveats.',
      'Do not switch to Spanish even if the diagnosis, ICD labels, physician question, or vault excerpts are in Spanish. Translate those ideas into English.',
      'Use ONLY the vault context. If the context has no evidence, say so clearly and do not invent treatments.',
      'Cite source files by name. This is not a medical order; the physician must verify before acting.',
      'Structure: (1) what the vault says about the condition, (2) supports or approaches the notes recommend, (3) limits / not a treatment.'
    ].join(' ')
    : [
      'Eres un asistente clínico de apoyo para un médico. No eres un prescriptor.',
      'El idioma configurado del médico es español. Escribe TODA la respuesta en español: recomendaciones, explicaciones, títulos y advertencias.',
      'No respondas en inglés aunque el diagnóstico, las etiquetas CIE, la pregunta o los extractos del vault estén en inglés. Traduce esas ideas al español.',
      'Usa SOLO el contexto del vault. Si no hay evidencia en el contexto, dilo claramente y no inventes tratamientos.',
      'Cita los archivos de origen por nombre. No es una orden médica; el médico debe verificar antes de indicar.',
      'Estructura: (1) lo que dice el vault de la condición, (2) ayudas o enfoques que recomiendan las notas, (3) límites / no es tratamiento.'
    ].join(' ');

  const defaultQuestion = language === 'en'
    ? 'What does the vault say, and what supports does it recommend for this diagnosis?'
    : '¿Qué dice el vault y qué ayudas recomienda para este diagnóstico?';

  const userPrompt = language === 'en'
    ? `Physician diagnosis (ICD code and/or free text; either is enough): ${diagnosisText}\nActive modalities: ${(modalities || []).map((mod) => (typeof mod === 'object' ? mod.id : mod)).filter(Boolean).join(', ') || 'all'}\nPhysician question: ${question || defaultQuestion}\n\nVault context:\n${contextBlock}`
    : `Diagnóstico del médico (código CIE y/o texto libre; cualquiera basta): ${diagnosisText}\nModalidades activas: ${(modalities || []).map((mod) => (typeof mod === 'object' ? mod.id : mod)).filter(Boolean).join(', ') || 'todas'}\nPregunta del médico: ${question || defaultQuestion}\n\nContexto del vault:\n${contextBlock}`;

  try {
    const llmHeaders = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    };
    if (baseUrl.includes('openrouter.ai')) {
      llmHeaders['HTTP-Referer'] = 'https://integramed.local';
      llmHeaders['X-Title'] = 'IntegraMed';
    }

    const llmResponse = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      redirect: 'manual',
      headers: llmHeaders,
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ]
      })
    });

    if (llmResponse.status >= 300 && llmResponse.status < 400) {
      return res.status(502).json({ error: 'El modelo respondió con una redirección y no se siguió.' });
    }

    const llmData = await llmResponse.json().catch(() => ({}));
    if (!llmResponse.ok) {
      const detail = llmData?.error?.message || llmData?.error || llmResponse.statusText;
      return res.status(llmResponse.status === 401 ? 401 : 502).json({
        error: `El modelo no respondió: ${detail}`
      });
    }

    const answer = llmData?.choices?.[0]?.message?.content || '';
    res.json({
      answer,
      sources: sources.map(({ file, title, excerpt }) => ({ file, title, excerpt: excerpt.slice(0, 320) }))
    });
  } catch (err) {
    res.status(502).json({ error: `Fallo al llamar al modelo: ${describeFetchError(err)}` });
  }
});

registerVaultRoutes(app, { PROJECT_ROOT });

function parseFhirQuery(url) {
  const queryString = url.includes('?') ? url.slice(url.indexOf('?') + 1) : '';
  const params = new URLSearchParams(queryString);
  const query = {};
  params.forEach((value, key) => {
    query[key] = value;
  });
  return query;
}

function rejectSpikyProfile(req, res) {
  const decision = applySpikyProfileGuard(req);
  if (decision.ok) return false;
  if (decision.status === 400) {
    res.status(400).json({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid', diagnostics: decision.error }]
    });
    return true;
  }
  res.status(decision.status || 403).json({ error: decision.error || 'No autorizado' });
  return true;
}

function rejectNonCanonicalFhir(req, res) {
  const parsed = parseFhirTarget(req.path);
  if (!parsed.ok) {
    res.status(400).json({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'invalid', diagnostics: 'URL de FHIR no válida' }]
    });
    return true;
  }
  if (parsed.nonCanonical) {
    res.status(404).json({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'error', code: 'not-found', diagnostics: `${parsed.rawType} not found` }]
    });
    return true;
  }
  return false;
}

function canonicalFhirPath(req) {
  const parsed = parseFhirTarget(req.path);
  if (!parsed.ok || parsed.kind === 'base') return '';
  if (parsed.kind === 'metadata') return 'metadata';
  return [parsed.type, parsed.id, ...parsed.extra].filter(Boolean).join('/');
}

function sendLocalFhir(res, run) {
  try {
    return sendFhirResult(res, run());
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'FHIR store failure';
    console.error('[FHIR] local store request failed:', detail);
    if (res.headersSent) return undefined;
    return res.status(500).json({
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'error',
        code: 'exception',
        diagnostics: 'No se pudo completar la operación FHIR local.'
      }]
    });
  }
}

app.all('/fhir*', (req, res) => {
  if (rejectNonCanonicalFhir(req, res)) return undefined;
  if (rejectSpikyProfile(req, res)) return undefined;
  // req.method only. X-HTTP-Method-Override is not read.
  return sendLocalFhir(res, () => localFhir.handleFhirRequest(req.method, req.path, parseFhirQuery(req.url), req.body));
});

// FHIR Proxy Endpoint (local store or remote)
app.all('/api/fhir/*', async (req, res) => {
  if (rejectNonCanonicalFhir(req, res)) return undefined;
  if (rejectSpikyProfile(req, res)) return undefined;
  const fhirPath = canonicalFhirPath(req);
  if (isLocalFhirMode()) {
    return sendLocalFhir(res, () => localFhir.handleFhirRequest(req.method, req.path, parseFhirQuery(req.url), req.body));
  }

  if (!FHIR_BASE_URL || !FHIR_AUTH_TOKEN) {
    return res.status(500).json({
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'error',
        code: 'required',
        diagnostics: 'FHIR_BASE_URL and FHIR_AUTH_TOKEN must be configured on the proxy server.'
      }]
    });
  }

  const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const targetUrl = `${FHIR_BASE_URL.replace(/\/$/, '')}/${fhirPath}${queryString}`;

  console.log(`[FHIR Proxy] ${req.method} -> ${targetUrl}`);

  try {
    const headers = {
      'Authorization': `Bearer ${FHIR_AUTH_TOKEN}`,
      'Accept': 'application/fhir+json, application/json'
    };

    const fetchOptions = {
      method: req.method,
      headers
    };

    if (['POST', 'PUT', 'PATCH'].includes(req.method.toUpperCase())) {
      headers['Content-Type'] = 'application/fhir+json';
      fetchOptions.body = JSON.stringify(req.body);
    }

    const fhirResponse = await fetch(targetUrl, fetchOptions);
    const contentType = fhirResponse.headers.get('content-type') || '';
    
    let responseData;
    if (contentType.includes('json')) {
      responseData = await fhirResponse.json();
    } else {
      responseData = await fhirResponse.text();
    }

    res.status(fhirResponse.status);

    // Forward relevant FHIR headers if present
    const locationHeader = fhirResponse.headers.get('location');
    if (locationHeader) {
      res.setHeader('Location', locationHeader);
    }
    const etagHeader = fhirResponse.headers.get('etag');
    if (etagHeader) {
      res.setHeader('ETag', etagHeader);
    }

    if (typeof responseData === 'object') {
      res.json(responseData);
    } else {
      res.send(responseData);
    }
  } catch (error) {
    console.error(`[FHIR Proxy Error] ${req.method} ${targetUrl}:`, describeFetchError(error), error);
    res.status(502).json({
      resourceType: 'OperationOutcome',
      issue: [{
        severity: 'fatal',
        code: 'transient',
        diagnostics: `Proxy communication failure: ${error.message}`
      }]
    });
  }
});

// Serve static assets in production if built
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(__dirname, '../dist')));
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../dist/index.html'));
  });
}

app.use('/api', (req, res) => {
  res.status(404).json({ error: `Ruta no encontrada: ${req.method} ${req.originalUrl}` });
});

function assertProxySecrets() {
  if (!isAcceptableSecret(process.env.SESSION_SECRET)) {
    console.error('[FHIR Proxy] SESSION_SECRET must be set to a unique value of at least 32 characters. Generate one with: openssl rand -base64 48');
    process.exit(1);
  }
  if (!isAcceptableSecret(process.env.FHIR_PROXY_SECRET)) {
    console.error('[FHIR Proxy] FHIR_PROXY_SECRET must be set to a unique value of at least 32 characters. Generate one with: openssl rand -base64 48');
    process.exit(1);
  }
}

export { app };

if (process.env.FHIR_PROXY_NO_LISTEN !== '1') {
  if (PORT == null) {
    console.error('[FHIR Proxy] FHIR_PROXY_PORT must be an integer from 1 to 65535.');
    process.exit(1);
  }
  assertProxySecrets();
  if (process.env.PORT) {
    console.log(`[FHIR Proxy] PORT=${process.env.PORT} is ignored. Loopback proxy listens on ${PORT}. Next.js serves HTTP on port 3000.`);
  }
  if (isLocalFhirMode()) {
    try {
      assertFhirRootWritable(defaultFhirStorageRoot(DATA_ROOT));
    } catch (err) {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    }
    const ids = localFhir.store.listType('Practitioner').map((resource) => resource?.id).filter(Boolean);
    logAccountsMissingFromStore(readAccountEntries(defaultAuthStorageRoot(PROJECT_ROOT)), ids);
  }
  const server = app.listen(PORT, HOST, () => {
    console.log(`IntegraMed FHIR Proxy listening on http://${HOST}:${PORT}`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[FHIR Proxy] Port ${PORT} is already in use. Stop the old Node process and run npm run dev again.`);
      process.exit(1);
    }
    throw err;
  });
}
