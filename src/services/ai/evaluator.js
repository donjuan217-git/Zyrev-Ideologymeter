import { z } from 'zod';
import { logger } from '../../utils/logger.js';
import {
  LIMITS,
  isValidHttpUrl,
  normalizeName,
  sanitizeText,
} from '../../utils/validators.js';
import { cleanDescriptionText, pickDistinctRoleColor } from './description-normalizer.js';
import { OllamaError } from './ollama-client.js';
import {
  IDEOLOGY_EVALUATOR_SYSTEM_PROMPT,
  JSON_REPAIR_SYSTEM_PROMPT,
  wrapUntrustedData,
} from './system-prompt.js';

const DEFAULT_MAX_CANDIDATES = 6;
const DEFAULT_MAX_RESEARCH_PROMPT_CHARS = 4500;

// Palabras vacias comunes ignoradas al preseleccionar coincidencias textuales
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'over', 'under',
  'political', 'ideology', 'movement', 'system', 'theory', 'society', 'social',
  'state', 'government', 'people', 'economic', 'economy', 'based', 'more', 'less',
  'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'its', 'their', 'about',
  'una', 'uno', 'las', 'los', 'del', 'que', 'por', 'para', 'con', 'sobre', 'como',
]);

// Esquema estricto para una coincidencia potencial o exacta detectada contra la base de datos
const MatchSchema = z
  .object({
    id: z.string().trim().min(1).max(100),
    name: z.string().trim().min(1).max(LIMITS.MAX_NAME_LENGTH),
    reason: z.string().trim().min(1).max(400),
  })
  .strict();

// Esquema estricto para fuentes verificables devueltas por el modelo
const SourceSchema = z
  .object({
    title: z.string().trim().min(1).max(LIMITS.MAX_SOURCE_TITLE_LENGTH),
    url: z.string().trim().refine((val) => isValidHttpUrl(val), {
      message: 'Must be a valid http or https URL.',
    }),
    relevance: z.string().trim().min(1).max(400),
  })
  .strict();

// Esquema estricto obligatorio de salida de evaluacion editorial (Prompt 3, seccion 6)
export const EvaluationResponseSchema = z
  .object({
    decision: z.enum(['Accepted', 'Rejected', 'Pending']),
    decisionReason: z.string().trim().min(1).max(600),
    realityStatus: z.enum(['documented', 'online_only', 'fictional', 'unverified']),
    realityExplanation: z.string().trim().min(1).max(LIMITS.MAX_STATUS_EXPLANATION_LENGTH),
    descriptionFinal: z.string().trim().min(1).max(LIMITS.MAX_DESCRIPTION_LENGTH),
    normalization: z.enum(['unchanged', 'expanded', 'summarized']),
    duplicateAssessment: z.enum(['none', 'possible', 'exact']),
    matches: z.array(MatchSchema).max(10),
    editorialChecks: z
      .object({
        structure: z.enum(['pass', 'fail', 'uncertain']),
        originality: z.enum(['pass', 'fail', 'uncertain']),
        consistency: z.enum(['pass', 'fail', 'uncertain']),
        serverRules: z.enum(['pass', 'fail', 'uncertain']),
      })
      .strict(),
    sources: z.array(SourceSchema).max(LIMITS.MAX_SOURCES_COUNT),
    roleColorHex: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Expected a 6-digit hex color like #668EAA.'),
    warnings: z.array(z.string().max(400)).max(20),
  })
  .strict();

/**
 * Tokeniza texto en palabras significativas en minusculas para preseleccionar candidatos similares.
 * @param {string} text
 * @returns {Set<string>}
 */
function tokenize(text) {
  const normalized = normalizeName(text || '');
  const rawTokens = normalized.split(/[^a-z0-9]+/).filter((token) => token.length >= 3);
  return new Set(rawTokens.filter((token) => !STOP_WORDS.has(token)));
}

/**
 * Calcula similitud de Jaccard entre dos conjuntos de tokens (0 a 1).
 * @param {Set<string>} setA
 * @param {Set<string>} setB
 * @returns {number}
 */
function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Calcula la distancia de Levenshtein acotada para nombres cortos de ideologias.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function levenshteinDistance(a, b) {
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  let prev = Array.from({ length: lenB + 1 }, (_, i) => i);
  let curr = new Array(lenB + 1);

  for (let i = 1; i <= lenA; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= lenB; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }

  return prev[lenB];
}

/**
 * Preselecciona las ideologias existentes mas relevantes para comparar sin desbordar el contexto.
 * Una similitud parcial nunca implica duplicacion automatica; solo prioriza candidatos para Ollama.
 * @param {{ name: string, description: string }} proposal
 * @param {Array<{ id: string, name: string, normalizedName?: string, description?: string, roleColor?: string }>} existingIdeologies
 * @param {number} [maxCandidates]
 * @returns {Array<{ id: string, name: string, description: string, score: number }>}
 */
export function selectCandidateIdeologies(proposal, existingIdeologies = [], maxCandidates = DEFAULT_MAX_CANDIDATES) {
  if (!Array.isArray(existingIdeologies) || existingIdeologies.length === 0) {
    return [];
  }

  const propNormName = normalizeName(proposal.name || '');
  const propNameTokens = tokenize(proposal.name || '');
  const propDescTokens = tokenize(proposal.description || '');

  const scored = existingIdeologies
    .filter((item) => item && typeof item.id === 'string' && typeof item.name === 'string')
    .map((item) => {
      const itemNormName = item.normalizedName || normalizeName(item.name);
      const itemNameTokens = tokenize(item.name);
      const itemDescTokens = tokenize(item.description || '');

      let nameScore = 0;
      if (propNormName && itemNormName) {
        if (propNormName === itemNormName) {
          nameScore = 1;
        } else if (propNormName.includes(itemNormName) || itemNormName.includes(propNormName)) {
          nameScore = 0.72;
        } else {
          const maxLen = Math.max(propNormName.length, itemNormName.length);
          const levRatio = maxLen > 0 ? 1 - levenshteinDistance(propNormName, itemNormName) / maxLen : 0;
          const tokenOverlap = jaccardSimilarity(propNameTokens, itemNameTokens);
          nameScore = Math.max(levRatio * 0.85, tokenOverlap);
        }
      }

      const descScore = jaccardSimilarity(propDescTokens, itemDescTokens);
      const combinedScore = Number((nameScore * 0.6 + descScore * 0.4).toFixed(4));

      return {
        id: item.id,
        name: item.name,
        description: sanitizeText(item.description || '', 320),
        score: combinedScore,
      };
    });

  return scored
    .filter((item) => item.score >= 0.08)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, maxCandidates));
}

/**
 * Extrae y parsea el objeto JSON devuelto por el modelo tolerando unicamente delimitadores accidentales.
 * @param {string} rawText
 * @returns {{ ok: true, data: unknown } | { ok: false, error: string }}
 */
export function parseModelJson(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Model output was empty.' };
  }

  try {
    return { ok: true, data: JSON.parse(trimmed) };
  } catch (directError) {
    // Fallback limitado si el modelo devolvio bloques ```json pese a las instrucciones
    const stripped = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    try {
      return { ok: true, data: JSON.parse(stripped) };
    } catch {
      return { ok: false, error: directError.message };
    }
  }
}

/**
 * Resume errores de Zod en mensajes concisos para el unico intento de reparacion.
 * @param {import('zod').ZodError} zodError
 * @returns {string[]}
 */
function formatZodIssues(zodError) {
  return zodError.issues.map((issue) => {
    const fieldPath = issue.path.length > 0 ? issue.path.join('.') : 'root';
    return `${fieldPath}: ${issue.message}`;
  });
}

/**
 * Construye el mensaje de usuario con todos los bloques no confiables delimitados y acotados.
 * @param {object} params
 * @returns {string}
 */
function buildEvaluationUserPrompt({
  name,
  description,
  principles,
  serverRules,
  candidates,
  researchResult,
}) {
  const researchPayload = (researchResult?.sources ?? [])
    .map((source, index) => ({
      index: index + 1,
      title: source.title,
      url: source.url,
      excerpt: sanitizeText(source.excerpt || source.snippet || '', 900),
    }));

  const researchSummary =
    researchPayload.length > 0
      ? wrapUntrustedData('web_research_sources', researchPayload, DEFAULT_MAX_RESEARCH_PROMPT_CHARS)
      : wrapUntrustedData(
          'web_research_sources',
          `No verifiable web research sources available (research status: ${researchResult?.status || 'unavailable'}). Do not invent sources or historical background.`,
          400
        );

  const candidatesPayload =
    candidates.length > 0
      ? wrapUntrustedData('existing_ideology_candidates', candidates, 2400)
      : wrapUntrustedData('existing_ideology_candidates', 'No similar existing ideologies found in the database.', 200);

  const parts = [
    'Evaluate the following political ideology proposal strictly according to the system instructions.',
    'All generated prose fields MUST be in English. Return ONLY the valid JSON object.',
    '',
    wrapUntrustedData('proposal_name', name, LIMITS.MAX_NAME_LENGTH),
    wrapUntrustedData('proposal_description', description, LIMITS.MAX_DESCRIPTION_LENGTH),
  ];

  if (principles) {
    parts.push(wrapUntrustedData('proposal_principles', principles, 500));
  }
  if (serverRules) {
    parts.push(wrapUntrustedData('server_rules', serverRules, 800));
  }

  parts.push(candidatesPayload, researchSummary);
  return parts.join('\n\n');
}

/**
 * Crea un resultado seguro Pending cuando la IA local falla o devuelve salidas invalidas tras reintento.
 * Asi la propuesta nunca se pierde y pasa limpiamente a revision manual.
 * @param {object} params
 * @returns {object}
 */
function createPendingFallback({
  name,
  description,
  existingColors,
  researchResult,
  decisionReason,
  realityExplanation,
  warning,
  status,
  requiresEvaluationRetry = false,
  errorCode = null,
}) {
  const safeDescription = cleanDescriptionText(description) || sanitizeText(name, LIMITS.MAX_NAME_LENGTH);
  const colorChoice = pickDistinctRoleColor(null, existingColors);
  const warnings = [warning, ...(researchResult?.warnings ?? [])].filter(Boolean).slice(0, 15);

  const groundedSources = (researchResult?.sources ?? []).slice(0, 5).map((source) => ({
    title: source.title,
    url: source.url,
    relevance: 'Retrieved during automated web research; pending manual review.',
  }));

  return {
    status,
    requiresEvaluationRetry,
    requiresManualReview: true,
    errorCode,
    evaluation: {
      decision: 'Pending',
      decisionReason,
      realityStatus: 'unverified',
      realityExplanation,
      descriptionFinal: safeDescription,
      normalization: 'unchanged',
      duplicateAssessment: 'possible',
      matches: [],
      editorialChecks: {
        structure: 'uncertain',
        originality: 'uncertain',
        consistency: 'uncertain',
        serverRules: 'uncertain',
      },
      sources: groundedSources,
      roleColorHex: colorChoice.color,
      warnings,
    },
    researchStatus: researchResult?.status ?? 'unavailable',
    candidatesEvaluated: [],
  };
}

/**
 * Aplica salvaguardas deterministas sobre la salida ya validada por Zod:
 * - Elimina fuentes/URLs inventadas que no estaban en la investigacion web.
 * - Rebaja realityStatus a "unverified" si afirma "documented" sin fuentes verificables.
 * - Fuerza "Pending" si duplicateAssessment es "possible" y la IA devolvio "Accepted".
 * - Ajusta roleColorHex si es invalido o demasiado similar a roles existentes.
 * @param {object} parsed
 * @param {object} params
 * @returns {object}
 */
function applyEditorialSafeguards(parsed, { researchResult, candidates, existingColors }) {
  const output = structuredClone(parsed);
  const warnings = [...output.warnings];

  // 1. Filtra fuentes inventadas y elimina duplicados comparando contra URLs reales de Web Research
  const allowedUrls = new Set((researchResult?.sources ?? []).map((src) => src.url));
  const seenSourceUrls = new Set();
  const groundedSources = [];
  let droppedUnverifiedSources = 0;
  let droppedDuplicateSources = 0;

  for (const source of output.sources) {
    if (!allowedUrls.has(source.url)) {
      droppedUnverifiedSources += 1;
      continue;
    }
    if (seenSourceUrls.has(source.url)) {
      droppedDuplicateSources += 1;
      continue;
    }
    seenSourceUrls.add(source.url);
    groundedSources.push(source);
  }

  if (droppedUnverifiedSources > 0) {
    warnings.push(
      `Removed ${droppedUnverifiedSources} unverified source reference(s) not present in web research results.`
    );
  }
  if (droppedDuplicateSources > 0) {
    warnings.push(`Removed ${droppedDuplicateSources} duplicate source reference(s).`);
  }
  output.sources = groundedSources;

  // 2. Evita marcar como "documented" sin ninguna fuente verificable en la investigacion
  if (output.realityStatus === 'documented' && groundedSources.length === 0) {
    output.realityStatus = 'unverified';
    output.realityExplanation =
      'No verifiable external sources were available to confirm documented status; downgraded to unverified.';
    warnings.push('Reality status downgraded from documented to unverified due to lack of grounded sources.');
  }

  // 3. Filtra coincidencias cuyos IDs no existan en los candidatos enviados y normaliza el nombre real
  const allowedCandidatesById = new Map(candidates.map((c) => [c.id, c]));
  output.matches = output.matches
    .filter((match) => allowedCandidatesById.has(match.id))
    .map((match) => ({
      ...match,
      name: allowedCandidatesById.get(match.id).name,
    }));

  // 4. Reglas conservadoras y resolucion de contradicciones editoriales sin alterar neutralidad politica
  const failedChecks = Object.entries(output.editorialChecks ?? {})
    .filter(([, value]) => value === 'fail')
    .map(([key]) => key);

  if (output.duplicateAssessment === 'exact' && output.decision === 'Accepted') {
    output.decision = 'Pending';
    output.decisionReason = `${output.decisionReason} (Held for moderation: contradictory exact duplicate assessment with Accepted decision.)`.slice(0, 600);
    warnings.push(
      'Decision changed from Accepted to Pending because duplicateAssessment is "exact".'
    );
  } else if (output.duplicateAssessment === 'possible' && output.decision === 'Accepted') {
    output.decision = 'Pending';
    output.decisionReason = `${output.decisionReason} (Held for moderation due to possible similarity.)`.slice(0, 600);
    warnings.push(
      'Decision changed from Accepted to Pending because duplicateAssessment is "possible".'
    );
  } else if (failedChecks.length > 0 && output.decision === 'Accepted') {
    output.decision = 'Pending';
    output.decisionReason = `${output.decisionReason} (Held for moderation: editorial check(s) failed: ${failedChecks.join(', ')}.)`.slice(0, 600);
    warnings.push(
      `Decision changed from Accepted to Pending due to failed editorial check(s): ${failedChecks.join(', ')}.`
    );
  }

  // Evita rechazar automaticamente por "duplicado exacto" si no sobrevivio ninguna coincidencia valida
  if (
    output.duplicateAssessment === 'exact' &&
    output.matches.length === 0 &&
    output.decision === 'Rejected' &&
    output.editorialChecks?.serverRules !== 'fail' &&
    output.editorialChecks?.structure !== 'fail' &&
    output.editorialChecks?.consistency !== 'fail'
  ) {
    output.decision = 'Pending';
    output.decisionReason = `${output.decisionReason} (Held for moderation: exact duplicate claimed without grounded existing match.)`.slice(0, 600);
    warnings.push(
      'Decision changed from Rejected to Pending because duplicateAssessment is "exact" with no grounded candidate match.'
    );
  }

  // 5. Garantiza color hexadecimal valido y distinto a roles existentes
  const colorChoice = pickDistinctRoleColor(output.roleColorHex, existingColors);
  output.roleColorHex = colorChoice.color;
  if (colorChoice.adjusted && colorChoice.reason) {
    warnings.push(colorChoice.reason);
  }

  // Conserva avisos relevantes de la investigacion web
  for (const researchWarning of researchResult?.warnings ?? []) {
    if (warnings.length >= 20) break;
    if (!warnings.includes(researchWarning)) {
      warnings.push(researchWarning);
    }
  }

  output.warnings = warnings.slice(0, 20);
  return output;
}

/**
 * Evaluador editorial completo que coordina investigacion web remota (opcional)
 * e inferencia local con Ollama de forma completamente desacoplada.
 */
export class IdeologyEvaluator {
  /**
   * @param {object} params
   * @param {import('./ollama-client.js').OllamaClient} params.ollamaClient
   * @param {import('./web-research.js').WebResearchClient | null} [params.webResearchClient]
   * @param {number} [params.maxCandidates]
   */
  constructor({
    ollamaClient,
    webResearchClient = null,
    maxCandidates = DEFAULT_MAX_CANDIDATES,
  }) {
    if (!ollamaClient) {
      throw new Error('IdeologyEvaluator requires an ollamaClient instance.');
    }
    this.ollamaClient = ollamaClient;
    this.webResearchClient = webResearchClient;
    this.maxCandidates = Math.max(1, maxCandidates);
  }

  /**
   * Ejecuta un unico intento de reparacion JSON ante fallos de sintaxis o esquema Zod.
   * @param {string} invalidOutput
   * @param {string[]} validationErrors
   * @returns {Promise<{ ok: true, data: object } | { ok: false, errors: string[] }>}
   */
  async attemptSingleRepair(invalidOutput, validationErrors) {
    const repairPrompt = [
      'The previous JSON evaluation output failed validation. Fix ONLY the formatting or schema errors below and return a single valid JSON object.',
      '',
      `Validation errors:\n${validationErrors.map((e) => `- ${e}`).join('\n')}`,
      '',
      wrapUntrustedData('invalid_model_output', invalidOutput, 8000),
    ].join('\n');

    const repairedResponse = await this.ollamaClient.chat({
      messages: [
        { role: 'system', content: JSON_REPAIR_SYSTEM_PROMPT },
        { role: 'user', content: repairPrompt },
      ],
      format: 'json',
      temperature: 0,
      label: 'evaluate-ideology-repair',
    });

    const parsed = parseModelJson(repairedResponse.content);
    if (!parsed.ok) {
      return { ok: false, errors: [parsed.error] };
    }

    const validated = EvaluationResponseSchema.safeParse(parsed.data);
    if (!validated.success) {
      return { ok: false, errors: formatZodIssues(validated.error) };
    }

    return { ok: true, data: validated.data };
  }

  /**
   * Evalua una propuesta de ideologia contra la base de datos y (si esta disponible) investigacion web.
   * @param {object} params
   * @param {string} params.name Nombre propuesto de la ideologia.
   * @param {string} params.description Descripcion proporcionada por el usuario.
   * @param {string} [params.principles] Principios clave opcionales para enriquecer las busquedas.
   * @param {string} [params.serverRules] Reglas adicionales configuradas por el servidor.
   * @param {Array<object>} [params.existingIdeologies] Ideologias ya aprobadas en ideologies.json.
   * @param {boolean} [params.skipWebResearch] Permite omitir investigacion remota si se desea.
   */
  async evaluate({
    name,
    description,
    principles = '',
    serverRules = '',
    existingIdeologies = [],
    skipWebResearch = false,
  }) {
    const cleanName = sanitizeText(name, LIMITS.MAX_NAME_LENGTH);
    const cleanDesc = cleanDescriptionText(description);
    const existingColors = existingIdeologies
      .map((item) => item?.roleColor)
      .filter((color) => typeof color === 'string');

    // 1. Investigacion web remota (totalmente desacoplada de la inferencia local)
    let researchResult = {
      status: 'skipped',
      queriesExecuted: [],
      sources: [],
      warnings: [],
    };

    if (!skipWebResearch && this.webResearchClient) {
      try {
        researchResult = await this.webResearchClient.researchIdeology(cleanName, {
          principles,
        });
      } catch (error) {
        logger.warn('Web research failed unexpectedly; proceeding with local evaluation.', {
          error,
        });
        researchResult = {
          status: 'unavailable',
          queriesExecuted: [],
          sources: [],
          warnings: ['Remote web research was unavailable; evaluated without external web sources.'],
        };
      }
    }

    // 2. Preseleccion acotada de candidatos similares para proteger la ventana de contexto
    const candidates = selectCandidateIdeologies(
      { name: cleanName, description: cleanDesc },
      existingIdeologies,
      this.maxCandidates
    );

    const userPrompt = buildEvaluationUserPrompt({
      name: cleanName,
      description: cleanDesc,
      principles,
      serverRules,
      candidates,
      researchResult,
    });

    // 3. Inferencia local con Ollama
    let rawResponse;
    try {
      rawResponse = await this.ollamaClient.chat({
        messages: [
          { role: 'system', content: IDEOLOGY_EVALUATOR_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        format: 'json',
        temperature: 0.1,
        label: 'evaluate-ideology',
      });
    } catch (error) {
      const errorCode = error instanceof OllamaError ? error.code : 'SERVER_UNAVAILABLE';
      logger.warn('Local Ollama evaluation failed; saving proposal for pending evaluation.', {
        errorCode,
        error,
      });

      return createPendingFallback({
        name: cleanName,
        description: cleanDesc,
        existingColors,
        researchResult,
        status: 'pending_evaluation',
        requiresEvaluationRetry: true,
        errorCode,
        decisionReason:
          'Automated AI evaluation could not be completed because the local Ollama service was unavailable. Saved for review.',
        realityExplanation:
          researchResult.sources.length > 0
            ? 'Web sources were collected, but local AI analysis could not finish.'
            : 'Insufficient automated analysis because the local AI service was unavailable.',
        warning: `Local Ollama unavailable (${errorCode}); proposal preserved for later evaluation or manual review.`,
      });
    }

    // 4. Parseo y validacion estricta mediante Zod (con maximo 1 intento de reparacion)
    let validatedData = null;
    const initialParse = parseModelJson(rawResponse.content);
    let validationErrors = [];

    if (initialParse.ok) {
      const initialCheck = EvaluationResponseSchema.safeParse(initialParse.data);
      if (initialCheck.success) {
        validatedData = initialCheck.data;
      } else {
        validationErrors = formatZodIssues(initialCheck.error);
      }
    } else {
      validationErrors = [initialParse.error];
    }

    if (!validatedData) {
      logger.warn('Initial AI evaluation JSON failed validation; attempting single repair.', {
        errors: validationErrors,
      });

      try {
        const repaired = await this.attemptSingleRepair(rawResponse.content, validationErrors);
        if (repaired.ok) {
          validatedData = repaired.data;
        } else {
          validationErrors = repaired.errors;
        }
      } catch (repairError) {
        const repairCode = repairError instanceof OllamaError ? repairError.code : 'REPAIR_FAILED';
        logger.warn('Single JSON repair attempt failed.', { errorCode: repairCode, error: repairError });
        validationErrors = [`Repair request failed (${repairCode}).`];
      }
    }

    if (!validatedData) {
      return createPendingFallback({
        name: cleanName,
        description: cleanDesc,
        existingColors,
        researchResult,
        status: 'pending_manual_review',
        requiresEvaluationRetry: false,
        errorCode: 'INVALID_AI_OUTPUT',
        decisionReason:
          'Automated evaluation returned invalid structured output twice and was queued for manual moderator review.',
        realityExplanation:
          'Automated reality classification could not be validated; manual review required.',
        warning: `AI output failed schema validation after one repair attempt: ${validationErrors.join('; ').slice(0, 260)}`,
      });
    }

    // 5. Aplica salvaguardas de integridad factual, duplicacion conservadora y color unico
    const finalEvaluation = applyEditorialSafeguards(validatedData, {
      researchResult,
      candidates,
      existingColors,
    });

    return {
      status: 'evaluated',
      requiresEvaluationRetry: false,
      requiresManualReview: finalEvaluation.decision === 'Pending',
      errorCode: null,
      evaluation: finalEvaluation,
      researchStatus: researchResult.status,
      candidatesEvaluated: candidates.map((c) => ({ id: c.id, name: c.name, score: c.score })),
      model: rawResponse.model,
    };
  }
}
