/**
 * Start everything the external coding agent needs:
 *   • the real Aetheio dev server (reused if it is already running)
 *   • Chrome/Edge with a dedicated persistent profile
 *   • the local model bridge the app is routed to
 *
 * The browser is visible by default because the real Supabase login (and any
 * captcha) may need a human once. After that, the profile keeps the session.
 */
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { PageDriver } from './browser';
import { HarnessBridge } from './bridge';

interface ServeOptions {
  appUrl: string;
  bridgePort: number;
  debugPort: number;
  headless: boolean;
  electron: boolean;
  sessionId: string;
}

function argValue(argv: string[], name: string): string | undefined {
  const exact = argv.find((arg) => arg.startsWith(`--${name}=`));
  if (exact) return exact.slice(name.length + 3);
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
  return undefined;
}

function parseOptions(): ServeOptions {
  const argv = process.argv.slice(2);
  const appUrl = argValue(argv, 'url') || process.env.AETHEIO_HARNESS_APP_URL || 'http://localhost:3005';
  const bridgePort = Number(argValue(argv, 'bridge-port') || process.env.AETHEIO_HARNESS_PORT || 3457);
  const debugPort = Number(
    argValue(argv, 'debug-port') ||
      process.env.AETHEIO_HARNESS_DEBUG_PORT ||
      9300 + Math.floor(Math.random() * 400)
  );
  const headless = argv.includes('--headless') || process.env.AETHEIO_HARNESS_HEADLESS === '1';
  const electron = argv.includes('--electron') || process.env.AETHEIO_HARNESS_ELECTRON === '1';
  const sessionId =
    argValue(argv, 'session') || `harness-${randomBytes(5).toString('hex')}`;
  if (!Number.isInteger(bridgePort) || bridgePort <= 0 || bridgePort > 65535) {
    throw new Error('--bridge-port must be a valid TCP port.');
  }
  if (!Number.isInteger(debugPort) || debugPort <= 0 || debugPort > 65535) {
    throw new Error('--debug-port must be a valid TCP port.');
  }
  return { appUrl, bridgePort, debugPort, headless, electron, sessionId };
}

async function main(): Promise<void> {
  const options = parseOptions();
  const artifactDir = path.join(process.cwd(), '.agent-harness', 'sessions', options.sessionId);
  const bridgeUrl = `http://127.0.0.1:${options.bridgePort}`;
  const page = new PageDriver({
    appUrl: options.appUrl,
    bridgeUrl,
    sessionId: options.sessionId,
    debugPort: options.debugPort,
    headless: options.headless,
    electron: options.electron,
    artifactDir,
  });
  const bridge = new HarnessBridge({
    sessionId: options.sessionId,
    page,
    artifactDir,
    port: options.bridgePort,
    host: '127.0.0.1',
  });

  const shutdown = async (code = 0) => {
    console.log('\n[harness] shutting down…');
    await bridge.stop().catch(() => undefined);
    await page.close().catch(() => undefined);
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));

  await bridge.start();
  // The CLI authenticates with the same session key the model endpoint uses.
  // Only a local process that can read this file can drive the control plane.
  const stateDir = path.join(process.cwd(), '.agent-harness');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, 'bridge.json'),
    JSON.stringify({ sessionId: options.sessionId, url: bridgeUrl, startedAt: Date.now() }, null, 2)
  );
  console.log('');
  console.log('Aetheio Agent Harness');
  console.log(`  bridge:  ${bridgeUrl}`);
  console.log(`  app:     ${options.appUrl}/chat`);
  console.log(`  session: ${options.sessionId}`);
  console.log(`  browser: ${options.headless ? 'headless' : 'visible'} (debug port ${options.debugPort})`);
  console.log(`  profile: ${page.profileDir}`);
  console.log(`  output:  ${artifactDir}`);
  console.log('');

  let probe;
  try {
    probe = await page.connect();
  } catch (error) {
    console.error(`[harness] could not open the real app: ${error instanceof Error ? error.message : String(error)}`);
    console.error('[harness] See .agent-harness/logs/ for the Vite and browser logs.');
    await shutdown(1);
    return;
  }

  if (probe.hasComposer) {
    console.log('[harness] The real ChatInterface is ready.');
    console.log('[harness] Next: npm run agent:harness:cli -- prompt "your prompt"');
  } else if (probe.hasLogin) {
    console.log('[harness] The real Aetheio login screen is open.');
    console.log('[harness] Sign in in the browser window (one time for this profile), then run:');
    console.log('[harness]   npm run agent:harness:cli -- login');
  } else {
    console.log('[harness] The app is loading. If it stays blank, run: npm run agent:harness:cli -- doctor');
  }
  if (options.headless && !probe.hasComposer) {
    console.log('[harness] Headless cannot complete an OAuth/captcha login. Restart without --headless for login.');
  }
  console.log('[harness] Keep this process running. Press Ctrl+C to stop.');
}

main().catch((error) => {
  console.error(`[harness] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
