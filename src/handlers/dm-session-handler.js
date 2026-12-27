import { logger } from '../utils/logger.js';
import { sanitizeText } from '../utils/validators.js';
import { sendSafeDm } from '../services/publication-service.js';

// Tiempo maximo de espera por sesion de creacion en DM: 10 minutos
export const DM_SESSION_TIMEOUT_MS = 10 * 60 * 1000;
// Limite maximo para adjuntos .txt (64 KB) para proteger RAM y ancho de banda
export const MAX_TXT_ATTACHMENT_BYTES = 64 * 1024;
// Longitud maxima del texto crudo aceptado desde DM antes de resumirlo con IA
export const MAX_RAW_SUBMISSION_CHARS = 4000;

// Hosts permitidos para descargar adjuntos enviados por Discord
const ALLOWED_ATTACHMENT_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
// Palabras aceptadas para cancelar la sesion (texto mostrado al usuario siempre en ingles)
const CANCEL_KEYWORDS = new Set(['cancel', 'cancelar']);

// Mapa en memoria de sesiones activas y temporizadores (respaldadas en data/jobs.json)
const activeSessions = new Map();
const sessionTimers = new Map();

/**
 * Construye el mensaje inicial en ingles con todas las instrucciones y reglas del comando /create.
 * @param {string} ideologyName
 * @returns {string}
 */
export function buildCreateInstructionsMessage(ideologyName) {
  return [
    `**New Ideology Proposal: ${ideologyName}**`,
    '',
    'Please reply to this direct message with the **full description** of the ideology.',
    '',
    '**Submission rules:**',
    '• Send either a **single plain-text message** or a **single `.txt` file** (max 64 KB).',
    '• **PDF, DOCX, images, and other file formats are not accepted.** Multiple files are also rejected.',
    '• The final published description has a **maximum of 500 characters**.',
    '• Descriptions **longer than 500 characters** will be summarized by AI while preserving core principles.',
    '• Descriptions **shorter than 250 characters** may be expanded by AI using only ideas you expressed (without inventing principles). If more detail is needed, you will be asked to clarify.',
    '• Type `cancel` at any time to cancel this submission.',
    '• This session expires automatically after **10 minutes**.',
  ].join('\n');
}

/**
 * Construye el mensaje inicial en ingles para /create-admin y !createadmin.
 * @param {string} ideologyName
 * @returns {string}
 */
export function buildAdminCreateInstructionsMessage(ideologyName) {
  return [
    `**Admin Ideology Registration: ${ideologyName}**`,
    '',
    'Please reply to this direct message with the **full description** of the ideology.',
    '',
    '**Submission rules:**',
    '• This administrative entry skips ordinary approval review, while still normalizing the text and classifying its existence status.',
    '• Send either a **single plain-text message** or a **single `.txt` file** (max 64 KB).',
    '• **PDF, DOCX, images, and other file formats are not accepted.** Multiple files are also rejected.',
    '• The final published description has a **maximum of 500 characters**.',
    '• Descriptions **longer than 500 characters** will be summarized by AI while preserving core principles.',
    '• Descriptions **shorter than 250 characters** may be expanded by AI without inventing principles.',
    '• Type `cancel` at any time to cancel this registration.',
    '• This session expires automatically after **10 minutes**.',
  ].join('\n');
}

/**
 * Construye el mensaje inicial en ingles para /edit y !edit.
 * @param {string} ideologyName
 * @returns {string}
 */
export function buildEditInstructionsMessage(ideologyName) {
  return [
    `**Edit Ideology Description: ${ideologyName}**`,
    '',
    'Please reply to this direct message with the **new description** for this ideology.',
    '',
    '**Submission rules:**',
    '• Send either a **single plain-text message** or a **single `.txt` file** (max 64 KB).',
    '• **PDF, DOCX, images, and other file formats are not accepted.** Multiple files are also rejected.',
    '• The final description has a **maximum of 500 characters**.',
    '• Descriptions **longer than 500 characters** will be summarized by AI while preserving core principles.',
    '• Descriptions **shorter than 250 characters** may be expanded by AI without inventing principles.',
    '• The existing Discord role ID and color will be preserved.',
    '• Type `cancel` at any time to cancel this edit.',
    '• This session expires automatically after **10 minutes**.',
  ].join('\n');
}

/**
 * Detiene y elimina el temporizador asociado a la sesion DM de un usuario.
 * @param {string} userId
 */
function clearSessionTimer(userId) {
  const timer = sessionTimers.get(userId);
  if (timer) {
    clearTimeout(timer);
    sessionTimers.delete(userId);
  }
}

/**
 * Finaliza una sesion en memoria y actualiza su tarea persistente en jobs.json.
 * @param {string} userId
 * @param {'completed' | 'cancelled' | 'failed'} finalStatus
 * @param {import('../storage/json-store.js').JsonStore} store
 * @param {string | null} [note]
 */
async function closeSession(userId, finalStatus, store, note = null) {
  clearSessionTimer(userId);
  const session = activeSessions.get(userId);
  activeSessions.delete(userId);

  if (session?.jobId && store) {
    try {
      await store.updateJob(session.jobId, {
        status: finalStatus,
        lastError: note ? sanitizeText(note, 500) : null,
      });
    } catch (error) {
      logger.warn('Failed to update DM session job status.', {
        userId,
        jobId: session.jobId,
        error,
      });
    }
  }

  return session ?? null;
}

/**
 * Programa el cierre automatico de una sesion DM cuando vence su tiempo limite.
 * @param {string} userId
 * @param {number} delayMs
 * @param {object} context
 */
function scheduleSessionTimeout(userId, delayMs, context) {
  clearSessionTimer(userId);
  const safeDelay = Math.max(0, delayMs);

  const timer = setTimeout(() => {
    void (async () => {
      const session = activeSessions.get(userId);
      if (!session) return;
      if (Date.now() < session.expiresAt) {
        scheduleSessionTimeout(userId, session.expiresAt - Date.now(), context);
        return;
      }

      await closeSession(userId, 'cancelled', context.store, 'DM session expired after timeout.');

      try {
        const user = context.client ? await context.client.users.fetch(userId).catch(() => null) : null;
        if (user) {
          await sendSafeDm(
            user,
            `Your creation session for **${session.ideologyName}** expired after 10 minutes of inactivity. Run \`/create\` or \`!create\` again whenever you are ready.`
          );
        }
      } catch (error) {
        logger.warn('Failed to notify user of expired DM session.', { userId, error });
      }
    })();
  }, safeDelay);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  sessionTimers.set(userId, timer);
}

/**
 * Indica si un usuario ya tiene una sesion activa de creacion de ideologia.
 * @param {string} userId
 * @returns {boolean}
 */
export function hasActiveDmSession(userId) {
  const session = activeSessions.get(userId);
  if (!session) {
    return false;
  }
  if (Date.now() >= session.expiresAt) {
    activeSessions.delete(userId);
    clearSessionTimer(userId);
    return false;
  }
  return true;
}

/**
 * Inicia una nueva sesion DM persistida en jobs.json para /create, /create-admin o /edit.
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.guildId
 * @param {string} params.ideologyName
 * @param {'create_public' | 'create_admin' | 'edit_ideology'} [params.mode]
 * @param {string | null} [params.targetIdeologyId]
 * @param {object} params.context
 * @param {string} [params.previousDraft]
 * @param {boolean} [params.awaitingClarification]
 * @param {number} [params.timeoutMs]
 * @returns {Promise<{ ok: boolean, session?: object, error?: string }>}
 */
export async function startDmSession({
  userId,
  guildId,
  ideologyName,
  mode = 'create_public',
  targetIdeologyId = null,
  context,
  previousDraft = '',
  awaitingClarification = false,
  timeoutMs = DM_SESSION_TIMEOUT_MS,
}) {
  const existingSession = activeSessions.get(userId);
  if (existingSession) {
    if (Date.now() < existingSession.expiresAt) {
      return {
        ok: false,
        error: 'You already have an active ideology session in your DMs. Complete it or type `cancel` first.',
      };
    }
    await closeSession(userId, 'cancelled', context.store, 'DM session expired after timeout.');
  }

  const now = Date.now();
  const expiresAt = now + timeoutMs;

  const job = await context.store.addJob({
    type: 'dm_create_session',
    status: 'processing',
    payload: {
      userId,
      guildId,
      ideologyName,
      mode,
      targetIdeologyId,
      expiresAt,
      awaitingClarification,
      previousDraft: sanitizeText(previousDraft, MAX_RAW_SUBMISSION_CHARS),
    },
    maxAttempts: 1,
  });

  const session = {
    jobId: job.id,
    userId,
    guildId,
    ideologyName,
    mode,
    targetIdeologyId,
    expiresAt,
    awaitingClarification,
    previousDraft,
  };

  activeSessions.set(userId, session);
  scheduleSessionTimeout(userId, timeoutMs, context);

  return { ok: true, session };
}

/**
 * Alias retrocompatible para iniciar una sesion DM publica de /create.
 * @param {object} params
 */
export async function startCreateDmSession(params) {
  return startDmSession({
    ...params,
    mode: params.mode ?? 'create_public',
  });
}

/**
 * Lee un adjunto .txt validado desde Discord CDN respetando un limite estricto de bytes.
 * @param {import('discord.js').Attachment} attachment
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<{ ok: boolean, text?: string, error?: string }>}
 */
export async function downloadTxtAttachment(attachment, fetchImpl = globalThis.fetch) {
  if (!attachment || typeof attachment.url !== 'string') {
    return { ok: false, error: 'Invalid attachment.' };
  }

  const filename = String(attachment.name || '').toLowerCase();
  if (!filename.endsWith('.txt')) {
    return {
      ok: false,
      error: 'Unsupported file format. Only a single `.txt` file is accepted (no PDF, DOCX, images, or other formats).',
    };
  }

  if (attachment.contentType && !String(attachment.contentType).toLowerCase().startsWith('text/plain')) {
    return {
      ok: false,
      error: 'Invalid file MIME type. Please upload a plain-text `.txt` file.',
    };
  }

  if (typeof attachment.size === 'number' && attachment.size > MAX_TXT_ATTACHMENT_BYTES) {
    return {
      ok: false,
      error: `The \`.txt\` file is too large (${attachment.size} bytes). Maximum allowed size is ${MAX_TXT_ATTACHMENT_BYTES} bytes (64 KB).`,
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(attachment.url);
  } catch {
    return { ok: false, error: 'Attachment URL could not be validated.' };
  }

  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, error: 'Attachment URLs with embedded credentials are not allowed.' };
  }

  if (parsedUrl.port && parsedUrl.port !== '443') {
    return { ok: false, error: 'Attachment URL port is not allowed.' };
  }

  if (parsedUrl.protocol !== 'https:' || !ALLOWED_ATTACHMENT_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
    return { ok: false, error: 'Attachment source host is not allowed.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetchImpl(parsedUrl.toString(), {
      redirect: 'manual',
      signal: controller.signal,
    });

    if ((response.status >= 300 && response.status < 400) || response.redirected) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, error: 'Attachment download redirect was blocked for security reasons.' };
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, error: 'Failed to download the `.txt` attachment from Discord.' };
    }

    const chunks = [];
    let totalBytes = 0;

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_TXT_ATTACHMENT_BYTES) {
            await reader.cancel().catch(() => {});
            return {
              ok: false,
              error: `The \`.txt\` file exceeded the maximum allowed size of ${MAX_TXT_ATTACHMENT_BYTES} bytes (64 KB).`,
            };
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength > MAX_TXT_ATTACHMENT_BYTES) {
        return {
          ok: false,
          error: `The \`.txt\` file exceeded the maximum allowed size of ${MAX_TXT_ATTACHMENT_BYTES} bytes (64 KB).`,
        };
      }
      chunks.push(buf);
      totalBytes = buf.byteLength;
    }

    const combinedBuffer = Buffer.concat(chunks, totalBytes);
    // Rechaza bytes NUL para impedir archivos binarios disfrazados de .txt
    if (combinedBuffer.includes(0)) {
      return {
        ok: false,
        error: 'The uploaded `.txt` file appears to contain binary data. Please upload plain UTF-8 text.',
      };
    }

    const text = combinedBuffer.toString('utf8').trim();
    if (!text) {
      return { ok: false, error: 'The uploaded `.txt` file is empty.' };
    }

    return { ok: true, text };
  } catch (error) {
    logger.warn('Failed to fetch .txt DM attachment.', { error });
    return { ok: false, error: 'Unable to read the attached `.txt` file. Please try again or paste the text directly.' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Restaura sesiones DM persistidas en data/jobs.json al reiniciar el bot y limpia las expiradas.
 * @param {object} context
 * @returns {Promise<number>} Cantidad de sesiones activas restauradas.
 */
export async function restorePersistedDmSessions(context) {
  const jobs = await context.store.getAllJobs({ status: ['processing'] });
  const dmJobs = jobs.filter((job) => job.type === 'dm_create_session');
  let restored = 0;

  for (const job of dmJobs) {
    const {
      userId,
      guildId,
      ideologyName,
      mode = 'create_public',
      targetIdeologyId = null,
      expiresAt,
      awaitingClarification,
      previousDraft,
    } = job.payload ?? {};
    if (!userId || !guildId || !ideologyName || typeof expiresAt !== 'number') {
      await context.store.updateJob(job.id, { status: 'failed', lastError: 'Malformed DM session payload.' });
      continue;
    }

    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      await context.store.updateJob(job.id, { status: 'cancelled', lastError: 'Session expired while bot was offline.' });
      continue;
    }

    activeSessions.set(userId, {
      jobId: job.id,
      userId,
      guildId,
      ideologyName,
      mode,
      targetIdeologyId,
      expiresAt,
      awaitingClarification: Boolean(awaitingClarification),
      previousDraft: previousDraft || '',
    });
    scheduleSessionTimeout(userId, remainingMs, context);
    restored += 1;
  }

  return restored;
}

/**
 * Procesa mensajes directos pertenecientes a una sesion activa de /create, /create-admin o /edit.
 * Devuelve true si el mensaje fue consumido por una sesion activa.
 * @param {import('discord.js').Message} message
 * @param {object} context
 * @returns {Promise<boolean>}
 */
export async function handleDmSessionMessage(message, context) {
  if (!message || message.guild || message.author?.bot) {
    return false;
  }

  const userId = message.author.id;
  const session = activeSessions.get(userId);
  if (!session) {
    return false;
  }
  if (Date.now() >= session.expiresAt) {
    await closeSession(userId, 'cancelled', context.store, 'DM session expired after timeout.');
    return false;
  }
  const textContent = String(message.content || '').trim();
  const attachments = message.attachments ? [...message.attachments.values()] : [];

  // Permite cancelar en cualquier momento antes de procesar
  if (attachments.length === 0 && CANCEL_KEYWORDS.has(textContent.toLowerCase())) {
    await closeSession(userId, 'cancelled', context.store, 'Cancelled by user.');
    await sendSafeDm(
      message.author,
      `Your session for **${session.ideologyName}** has been cancelled.`
    );
    return true;
  }

  // Valida que no haya multiples archivos adjuntos
  if (attachments.length > 1) {
    await sendSafeDm(
      message.author,
      'Please send only **one** `.txt` file or a single plain-text message. Multiple files are not accepted.'
    );
    return true;
  }

  let submittedText = '';

  if (attachments.length === 1) {
    const fileResult = await downloadTxtAttachment(attachments[0], context.fetchImpl);
    if (!fileResult.ok) {
      await sendSafeDm(message.author, fileResult.error);
      return true;
    }
    submittedText = textContent ? `${textContent}\n\n${fileResult.text}` : fileResult.text;
  } else {
    if (!textContent) {
      await sendSafeDm(
        message.author,
        'Your message was empty. Please send the ideology description as plain text or attach a single `.txt` file (or type `cancel`).'
      );
      return true;
    }
    submittedText = textContent;
  }

  if (submittedText.length > MAX_RAW_SUBMISSION_CHARS) {
    await sendSafeDm(
      message.author,
      `Your submitted text is too long (${submittedText.length} characters). Please keep the raw submission under ${MAX_RAW_SUBMISSION_CHARS} characters so it can be processed safely.`
    );
    return true;
  }

  // Si el usuario esta aclarando una descripcion previa muy corta, combina ambas
  const combinedDescription =
    session.awaitingClarification && session.previousDraft
      ? `${session.previousDraft}\n\n${submittedText}`
      : submittedText;

  const sessionMode = session.mode || 'create_public';

  // Persiste primero el trabajo destino (jobs.json) antes de cerrar la sesion DM
  // para evitar perder la descripcion del usuario si ocurre un fallo o reinicio intermedio.
  try {
    if (sessionMode === 'edit_ideology' && typeof context.onAdminEditSubmission === 'function') {
      await context.onAdminEditSubmission({
        user: message.author,
        userId,
        guildId: session.guildId,
        ideologyId: session.targetIdeologyId,
        ideologyName: session.ideologyName,
        rawDescription: combinedDescription,
        context,
      });
    } else if (sessionMode === 'create_admin' && typeof context.onAdminCreateSubmission === 'function') {
      await context.onAdminCreateSubmission({
        user: message.author,
        userId,
        guildId: session.guildId,
        ideologyName: session.ideologyName,
        rawDescription: combinedDescription,
        context,
      });
    } else if (typeof context.onCreateSubmission === 'function') {
      await context.onCreateSubmission({
        user: message.author,
        userId,
        guildId: session.guildId,
        ideologyName: session.ideologyName,
        rawDescription: combinedDescription,
        context,
      });
    }
  } catch (error) {
    logger.error('Failed to persist downstream job from DM session.', {
      userId,
      guildId: session.guildId,
      ideologyName: session.ideologyName,
      mode: sessionMode,
      error,
    });
    await closeSession(userId, 'failed', context.store, 'Failed to enqueue submission job.');
    await sendSafeDm(
      message.author,
      `Could not queue your submission for **${session.ideologyName}** right now due to a storage error. Please try again shortly.`
    );
    return true;
  }

  await closeSession(userId, 'completed', context.store);

  const ackMessage =
    sessionMode === 'edit_ideology'
      ? `Thank you! Your updated description for **${session.ideologyName}** has been received and queued for processing. You will receive another DM once updated.`
      : sessionMode === 'create_admin'
        ? `Thank you! Your description for **${session.ideologyName}** has been received and queued for administrative registration. You will receive another DM once published.`
        : `Thank you! Your description for **${session.ideologyName}** has been received and queued for review. You will receive another DM once evaluation finishes.`;

  await sendSafeDm(message.author, ackMessage);

  return true;
}

/**
 * Cancela manualmente una sesion activa (util para administracion y pruebas).
 * @param {string} userId
 * @param {import('../storage/json-store.js').JsonStore} store
 */
export async function cancelDmSession(userId, store) {
  return closeSession(userId, 'cancelled', store, 'Cancelled programmatically.');
}
