# Zyrev-Ideologymeter

Bot de Discord desarrollado con **Node.js (ES Modules)**, **Discord.js 14** e integración con **Ollama local** y **Ollama Cloud** para registrar, investigar, clasificar y administrar ideologías políticas.

## Arquitectura y entorno objetivo

- **Plataforma prevista:** Oracle Cloud Always Free
- **Sistema operativo:** Ubuntu Server 24.04 ARM64 (AArch64)
- **Recursos:** 2 OCPU, 12 GB de RAM, hasta 200 GB de almacenamiento, sin GPU dedicada
- **Runtime:** Node.js 24 LTS (compatible con ARM64; `package.json` admite `>=22.0.0`)
- **Dependencias:** `discord.js`, `dotenv`, `zod` (100% JavaScript puro, sin módulos nativos ni requisitos de GPU)
- **Almacenamiento principal:** [`data/ideologies.json`](data/ideologies.json) (registro persistente único con **31 entradas precargadas**: 6 brújulas principales, 19 ideologías políticas y 6 sistemas de creencias)

> **Advertencia de verificación en producción:** Las pruebas automatizadas de este repositorio se ejecutaron en una VM Linux **x86_64** de desarrollo con **Node.js 22** (`v22.23.5`) y respuestas simuladas para Discord y Ollama. **Antes de declarar el rendimiento adecuado para producción**, repite las pruebas de memoria, latencia y carga directamente en la instancia Oracle Cloud **ARM64** real con **Node.js 24 LTS**, `qwen3.5:4b` cargado y credenciales activas.

## Comandos principales

```
# Instalar dependencias
npm install

# Registrar comandos slash en DISCORD_GUILD_ID (o globalmente si no se define)
npm run deploy:commands

# Registrar comandos slash globalmente
npm run deploy:global

# Iniciar el bot
npm start

# Ejecutar copia de seguridad manual de los JSON
npm run backup

# Ejecutar la suite completa de pruebas unitarias, funcionales y de seguridad
npm test
```
