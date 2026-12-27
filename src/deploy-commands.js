import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { REST, Routes } from 'discord.js';
import { loadCommands } from './handlers/interaction-handler.js';
import { logger } from './utils/logger.js';
import { validateEnvironment } from './utils/validators.js';

/**
 * Despliega los comandos slash cargados modularmente en Discord (servidor o global).
 * @param {{ global?: boolean, clear?: boolean }} [options]
 */
export async function deployCommands({ global = false, clear = false } = {}) {
  const validation = validateEnvironment({
    requireDiscord: true,
    requireClientId: true,
    requireGuildId: false,
  });

  if (!validation.valid) {
    logger.error('Cannot deploy commands due to invalid environment configuration.', {
      errors: validation.errors,
    });
    process.exitCode = 1;
    return false;
  }

  const { discordToken, discordClientId, discordGuildId } = validation.config;
  const deployGlobal = global || !discordGuildId;

  const { commandData, loadedCount, skipped } = await loadCommands();

  if (skipped.length > 0) {
    logger.warn('Some command files were skipped during loading.', { skipped });
  }

  if (loadedCount === 0 && !clear) {
    logger.info('No slash command modules found in src/commands yet. Nothing to deploy.');
    return true;
  }

  const rest = new REST({ version: '10' }).setToken(discordToken);
  const route = deployGlobal
    ? Routes.applicationCommands(discordClientId)
    : Routes.applicationGuildCommands(discordClientId, discordGuildId);

  const scope = deployGlobal ? 'global' : `guild (${discordGuildId})`;
  logger.info(`Deploying ${commandData.length} slash command(s) to ${scope}...`, {
    commands: commandData.map((cmd) => cmd.name),
  });

  await rest.put(route, { body: commandData });

  logger.info(`Successfully deployed ${commandData.length} slash command(s) to ${scope}.`);
  return true;
}

// Ejecuta el despliegue solo cuando el archivo se invoca directamente desde la CLI
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  deployCommands({
    global: args.has('--global'),
    clear: args.has('--clear'),
  }).catch((error) => {
    logger.error('Failed to deploy slash commands.', { error });
    process.exit(1);
  });
}
