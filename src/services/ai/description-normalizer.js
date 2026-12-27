import { z } from 'zod';
import { logger } from '../../utils/logger.js';
import { LIMITS, isValidHexColor, sanitizeText } from '../../utils/validators.js';
import {
  DESCRIPTION_NORMALIZER_SYSTEM_PROMPT,
  wrapUntrustedData,
} from './system-prompt.js';

// Paleta de colores de respaldo bien espaciados visualmente para roles de Discord
export const FALLBACK_ROLE_PALETTE = Object.freeze([
  '#3B82F6', // Azul
  '#E11D48', // Carmesi
  '#10B981', // Esmeralda
  '#F59E0B', // Ambar
  '#8B5CF6', // Violeta
  '#06B6D4', // Cian
  '#EC4899', // Rosa
  '#84CC16', // Lima
  '#F97316', // Naranja
  '#6366F1', // Indigo
  '#14B8A6', // Turquesa
  '#A855F7', // Purpura
  '#EF4444', // Rojo
  '#22C55E', // Verde
  '#0EA5E9', // Celeste
  '#64748B', // Pizarra
]);

// Limites de longitud para la descripcion publica final de una ideologia
export const DESCRIPTION_MIN_LENGTH = 250;
export const DESCRIPTION_MAX_LENGTH = 500;

// Esquema estricto para respuestas del normalizador de descripciones
export const NormalizationResultSchema = z
  .object({
    descriptionFinal: z.string().trim().min(1).max(LIMITS.MAX_DESCRIPTION_LENGTH),
    normalization: z.enum(['unchanged', 'expanded', 'summarized']),
    needsClarification: z.boolean().optional().default(false),
    clarificationQuestion: z.string().trim().max(400).nullable().optional().default(null),
    warnings: z.array(z.string().max(300)).max(10).default([]),
  })
  .strict();

/**
 * Convierte un color hexadecimal #RRGGBB a componentes RGB.
 * @param {string} hex
 * @returns {{ r: number, g: number, b: number } | null}
 */
export function hexToRgb(hex) {
  if (!isValidHexColor(hex)) {
    return null;
  }
  const clean = hex.slice(1);
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

/**
 * Calcula la distancia euclidiana RGB entre dos colores hexadecimales.
 * @param {string} hexA
 * @param {string} hexB
 * @returns {number}
 */
export function colorDistanceRgb(hexA, hexB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  if (!a || !b) {
    return 0;
  }
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Comprueba si un color es demasiado cercano a cualquiera de los ya usados en el servidor.
 * @param {string} candidateHex
 * @param {string[]} existingHexColors
 * @param {number} minDistance
 * @returns {boolean}
 */
function isTooCloseToExisting(candidateHex, existingHexColors, minDistance) {
  const normalizedCandidate = candidateHex.toUpperCase();
  for (const existing of existingHexColors) {
    if (!isValidHexColor(existing)) continue;
    if (existing.toUpperCase() === normalizedCandidate) {
      return true;
    }
    if (colorDistanceRgb(normalizedCandidate, existing) < minDistance) {
      return true;
    }
  }
  return false;
}

/**
 * Valida un color hexadecimal y garantiza que no sea demasiado parecido a otros roles existentes.
 * Si el color es invalido o colisiona, elige un color alternativo de la paleta o el mas distante posible.
 * @param {string | null | undefined} preferredHex
 * @param {string[]} [existingHexColors]
 * @param {number} [minDistance]
 * @returns {{ color: string, adjusted: boolean, reason: string | null }}
 */
export function pickDistinctRoleColor(preferredHex, existingHexColors = [], minDistance = 60) {
  const validExisting = existingHexColors.filter((hex) => isValidHexColor(hex));
  const candidate = typeof preferredHex === 'string' ? preferredHex.trim().toUpperCase() : '';

  if (isValidHexColor(candidate) && !isTooCloseToExisting(candidate, validExisting, minDistance)) {
    return { color: candidate, adjusted: false, reason: null };
  }

  const invalidPreferred = !isValidHexColor(candidate);

  // Busca primero un color de la paleta que respete la distancia minima
  for (const paletteColor of FALLBACK_ROLE_PALETTE) {
    if (!isTooCloseToExisting(paletteColor, validExisting, minDistance)) {
      return {
        color: paletteColor,
        adjusted: true,
        reason: invalidPreferred
          ? `Suggested role color was invalid; assigned fallback ${paletteColor}.`
          : `Suggested role color ${candidate} was too similar to an existing role; assigned ${paletteColor}.`,
      };
    }
  }

  // Si la paleta entera esta cerca de colores existentes, elige el que maximiza la distancia minima
  let bestColor = FALLBACK_ROLE_PALETTE[0];
  let bestMinDist = -1;

  for (const paletteColor of FALLBACK_ROLE_PALETTE) {
    const minDist =
      validExisting.length === 0
        ? 442
        : Math.min(...validExisting.map((hex) => colorDistanceRgb(paletteColor, hex)));
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestColor = paletteColor;
    }
  }

  return {
    color: bestColor,
    adjusted: true,
    reason: invalidPreferred
      ? `Suggested role color was invalid; assigned most distinct fallback ${bestColor}.`
      : `Suggested role color ${candidate} was too similar to existing roles; assigned ${bestColor}.`,
  };
}

/**
 * Extrae y parsea de forma segura un objeto JSON desde la respuesta del modelo.
 * @param {string} rawText
 * @returns {unknown}
 */
function parseJsonSafely(rawText) {
  const trimmed = String(rawText || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const withoutFences = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    return JSON.parse(withoutFences);
  }
}

/**
 * Limpieza basica previa sin llamadas al modelo para evitar espacios redundantes y desbordes.
 * @param {string} text
 * @returns {string}
 */
export function cleanDescriptionText(text) {
  return sanitizeText(String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n'), LIMITS.MAX_DESCRIPTION_LENGTH);
}

/**
 * Verifica en JavaScript la longitud final tras la normalizacion:
 * - Si excede maxLength (500), recorta limpiamente en limite de frase o palabra.
 * - Si requiere aclaracion por ser menor a minLength (250), conserva el indicador sin inventar contenido.
 * @param {string} text
 * @param {number} [maxLength]
 * @returns {{ text: string, truncated: boolean }}
 */
export function enforceMaxDescriptionLength(text, maxLength = DESCRIPTION_MAX_LENGTH) {
  const cleaned = cleanDescriptionText(text);
  if (cleaned.length <= maxLength) {
    return { text: cleaned, truncated: false };
  }

  const sliced = cleaned.slice(0, maxLength - 3);
  const lastPeriod = sliced.lastIndexOf('.');
  const lastSpace = sliced.lastIndexOf(' ');
  const cutIndex =
    lastPeriod >= Math.floor(maxLength * 0.6)
      ? lastPeriod + 1
      : lastSpace > Math.floor(maxLength * 0.6)
        ? lastSpace
        : maxLength - 3;

  const finalText = cutIndex === lastPeriod + 1 ? sliced.slice(0, cutIndex).trim() : `${sliced.slice(0, cutIndex).trim()}...`;
  return { text: finalText, truncated: true };
}

// Scripts no latinos usados como senal conservadora de contenido fuera del ingles
const NON_LATIN_SCRIPT_REGEX = /[\u0370-\u03FF\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/g;

// Palabras funcionales frecuentes para detectar textos claramente en otro idioma latino
const ENGLISH_STOPWORDS = new Set([
  'the', 'and', 'of', 'to', 'in', 'is', 'that', 'for', 'with', 'as', 'by', 'on',
  'are', 'from', 'this', 'which', 'it', 'or', 'be', 'an', 'through', 'based', 'its',
]);
const NON_ENGLISH_LATIN_STOPWORDS = new Set([
  // Espanol / portugues / frances / italiano / aleman de alta frecuencia sin solapamiento con ingles
  'el', 'la', 'los', 'las', 'una', 'uno', 'del', 'que', 'por', 'para', 'con', 'sobre',
  'como', 'es', 'son', 'esta', 'este', 'sus', 'pero', 'sin', 'donde', 'entre', 'desde',
  'hacia', 'tambien', 'mas', 'muy', 'seu', 'sua', 'dos', 'das', 'uma', 'com', 'nao',
  'mais', 'les', 'des', 'une', 'dans', 'pour', 'sur', 'avec', 'par', 'est', 'sont',
  'der', 'die', 'das', 'und', 'ist', 'ein', 'eine', 'nicht', 'mit', 'von', 'auf', 'che',
  'della', 'degli', 'nella', 'sono', 'per', 'con',
]);

/**
 * Heuristica conservadora para detectar descripciones claramente fuera del ingles
 * sin generar falsos positivos con prestamos o nombres propios en ingles.
 * @param {string} text
 * @returns {boolean}
 */
export function isLikelyNonEnglish(text) {
  const sample = String(text || '').trim();
  if (!sample) {
    return false;
  }

  const nonLatinMatches = sample.match(NON_LATIN_SCRIPT_REGEX) ?? [];
  if (nonLatinMatches.length >= 3) {
    return true;
  }

  const tokens = sample
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 2);

  if (tokens.length < 4) {
    return false;
  }

  let englishHits = 0;
  let foreignHits = 0;
  for (const token of tokens) {
    if (ENGLISH_STOPWORDS.has(token)) englishHits += 1;
    if (NON_ENGLISH_LATIN_STOPWORDS.has(token)) foreignHits += 1;
  }

  return foreignHits >= 3 && foreignHits > englishHits;
}

/**
 * Normaliza y traduce (si es necesario) la descripcion de una ideologia al ingles mediante Ollama local.
 * Preserva fielmente el significado original, verifica la regla 250-500 caracteres en JavaScript
 * y nunca pierde el texto si Ollama falla.
 * @param {object} params
 * @param {string} params.name
 * @param {string} params.description
 * @param {import('./ollama-client.js').OllamaClient | null | undefined} params.ollamaClient
 * @param {Array<{ title: string, url: string, excerpt?: string }>} [params.researchSources]
 * @param {number} [params.minLength]
 * @param {number} [params.maxLength]
 * @param {boolean} [params.enforceLength] Si es true, aplica las reglas 250-500 en JavaScript.
 * @returns {Promise<{ descriptionFinal: string, normalization: 'unchanged' | 'expanded' | 'summarized', needsClarification: boolean, clarificationQuestion: string | null, warnings: string[] }>}
 */
export async function normalizeDescription({
  name,
  description,
  ollamaClient,
  researchSources = [],
  minLength = DESCRIPTION_MIN_LENGTH,
  maxLength = DESCRIPTION_MAX_LENGTH,
  enforceLength = false,
}) {
  const cleanedOriginal = cleanDescriptionText(description);
  if (!cleanedOriginal) {
    return {
      descriptionFinal: '',
      normalization: 'unchanged',
      needsClarification: true,
      clarificationQuestion: 'Please provide a description explaining the core principles of this ideology.',
      warnings: ['Submitted description was empty.'],
    };
  }

  if (!ollamaClient) {
    const fallbackWarnings = ['Local AI normalizer was unavailable; kept the cleaned original description.'];
    let finalText = cleanedOriginal;
    let normalization = 'unchanged';
    let needsClarification = false;
    let clarificationQuestion = null;

    if (enforceLength && cleanedOriginal.length > maxLength) {
      const enforced = enforceMaxDescriptionLength(cleanedOriginal, maxLength);
      finalText = enforced.text;
      normalization = 'summarized';
      fallbackWarnings.push(`Description exceeded ${maxLength} characters and was trimmed because AI was unavailable.`);
    }

    if (enforceLength && isLikelyNonEnglish(finalText)) {
      needsClarification = true;
      clarificationQuestion =
        'The local AI translator is currently unavailable, so this description could not be translated into English. Please submit an English description (250-500 characters) or try again later.';
      fallbackWarnings.push('Non-English description could not be translated while AI was unavailable.');
    } else if (enforceLength && finalText.length < minLength) {
      needsClarification = true;
      clarificationQuestion = `Your description is currently ${finalText.length} characters. Please add more details about the ideology's core principles so it can reach at least ${minLength} characters (max ${maxLength}) without inventing information.`;
    }

    return {
      descriptionFinal: finalText,
      normalization,
      needsClarification,
      clarificationQuestion,
      warnings: fallbackWarnings,
    };
  }

  const compactSources = researchSources
    .slice(0, 3)
    .map((src) => `- ${src.title} (${src.url}): ${sanitizeText(src.excerpt || '', 300)}`)
    .join('\n');

  const lengthDirective = enforceLength
    ? cleanedOriginal.length > maxLength
      ? `The input is ${cleanedOriginal.length} characters (above ${maxLength}). Summarize it to <= ${maxLength} characters preserving core principles.`
      : cleanedOriginal.length < minLength
        ? `The input is ${cleanedOriginal.length} characters (below ${minLength}). Expand it to ${minLength}-${maxLength} characters ONLY using ideas already stated by the author. If impossible without inventing facts, set needsClarification=true and ask a brief clarificationQuestion.`
        : `The input is ${cleanedOriginal.length} characters (within ${minLength}-${maxLength}). Keep it faithful and <= ${maxLength} characters.`
    : 'Normalize and, if not in English, faithfully translate the following ideology description into clear English.';

  const userPrompt = [
    lengthDirective,
    'Do not add unsupported facts or opinions.',
    '',
    wrapUntrustedData('ideology_name', name, 150),
    wrapUntrustedData('original_description', cleanedOriginal, LIMITS.MAX_DESCRIPTION_LENGTH),
    compactSources ? wrapUntrustedData('research_context', compactSources, 1200) : '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const response = await ollamaClient.chat({
      messages: [
        { role: 'system', content: DESCRIPTION_NORMALIZER_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      format: 'json',
      temperature: 0.1,
      numPredict: 800,
      label: 'normalize-description',
    });

    const parsedJson = parseJsonSafely(response.content);
    const validated = NormalizationResultSchema.safeParse(parsedJson);

    if (!validated.success) {
      logger.warn('Description normalizer returned schema-invalid JSON; keeping original description.', {
        issues: validated.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      });
      const fallback = enforceLength ? enforceMaxDescriptionLength(cleanedOriginal, maxLength) : { text: cleanedOriginal, truncated: false };
      const nonEnglishFallback = enforceLength && isLikelyNonEnglish(fallback.text);
      const tooShortFallback = enforceLength && fallback.text.length < minLength;
      const warnings = ['AI description normalization returned invalid output; kept original text.'];
      let clarificationQuestion = null;

      if (nonEnglishFallback) {
        clarificationQuestion =
          'The description could not be reliably translated into English. Please provide an English version (250-500 characters) or try again.';
        warnings.push('Non-English description held for clarification after invalid AI output.');
      } else if (tooShortFallback) {
        clarificationQuestion = `Your description is currently ${fallback.text.length} characters and automated expansion returned invalid output. Please provide more detail (target: ${minLength}-${maxLength} characters).`;
      }

      return {
        descriptionFinal: fallback.text,
        normalization: fallback.truncated ? 'summarized' : 'unchanged',
        needsClarification: nonEnglishFallback || tooShortFallback,
        clarificationQuestion,
        warnings,
      };
    }

    const result = { ...validated.data, warnings: [...validated.data.warnings] };

    // Verificacion obligatoria en JavaScript de los limites finales tras la normalizacion
    if (enforceLength && result.descriptionFinal.length > maxLength) {
      const enforced = enforceMaxDescriptionLength(result.descriptionFinal, maxLength);
      result.descriptionFinal = enforced.text;
      result.normalization = 'summarized';
      result.warnings.push(`Normalized description exceeded ${maxLength} characters and was trimmed to fit.`);
    }

    if (enforceLength && !result.needsClarification && isLikelyNonEnglish(result.descriptionFinal)) {
      result.needsClarification = true;
      result.clarificationQuestion =
        'The normalized description does not appear to be in English. Please submit or clarify the ideology description in English (250-500 characters).';
      result.warnings.push('Normalized output appeared non-English and was held for clarification.');
    }

    if (enforceLength && !result.needsClarification && result.descriptionFinal.length < minLength) {
      result.needsClarification = true;
      result.clarificationQuestion =
        result.clarificationQuestion ||
        `Your description is currently ${result.descriptionFinal.length} characters. Please share more details about its core principles (target: ${minLength}-${maxLength} characters).`;
    }

    return result;
  } catch (error) {
    logger.warn('Description normalization failed; keeping original description.', {
      error,
    });
    const fallback = enforceLength ? enforceMaxDescriptionLength(cleanedOriginal, maxLength) : { text: cleanedOriginal, truncated: false };
    const nonEnglishFallback = enforceLength && isLikelyNonEnglish(fallback.text);
    const tooShortFallback = enforceLength && fallback.text.length < minLength;
    const warnings = ['AI description normalization could not complete; kept original text.'];
    let clarificationQuestion = null;

    if (nonEnglishFallback) {
      clarificationQuestion =
        'The description could not be translated into English because automated normalization failed. Please submit an English description (250-500 characters) or try again later.';
      warnings.push('Non-English description held for clarification after normalization error.');
    } else if (tooShortFallback) {
      clarificationQuestion = `Your description is currently ${fallback.text.length} characters and the local AI normalizer is currently unavailable. Please provide more detail (minimum ${minLength} characters, maximum ${maxLength}).`;
    }

    return {
      descriptionFinal: fallback.text,
      normalization: fallback.truncated ? 'summarized' : 'unchanged',
      needsClarification: nonEnglishFallback || tooShortFallback,
      clarificationQuestion,
      warnings,
    };
  }
}
