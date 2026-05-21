import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import { resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';

import { defineBrowserProvider } from '@vitest/browser';
import {
  PlaywrightBrowserProvider,
  type PlaywrightProviderOptions,
} from '@vitest/browser-playwright';
import type {
  BrowserProvider,
  BrowserProviderOption,
  CDPSession,
  TestProject,
} from 'vitest/node';

const execFileAsync = promisify(execFile);

const SERVER_PORT_IN_CONTAINER = 5555;
const STARTUP_TIMEOUT_MS = 30_000;

type ResolvePathData = {
  arg: string;
  ext: string;
  browserName: string;
  platform: NodeJS.Platform;
  root: string;
  screenshotDirectory: string;
  attachmentsDir: string;
  testFileDirectory: string;
  testFileName: string;
};

/**
 * `toMatchScreenshot.resolveScreenshotPath` override that pins the platform
 * segment to `linux`. The dockerized provider always renders under Linux
 * Chromium, so without this `pnpm test` on macOS would write `*-darwin.png`
 * (host platform) while the bytes are Linux — and CI then looks for
 * `*-linux.png`. Only wire this in when using {@link dockerizedPlaywright}.
 */
export function resolveDockerScreenshotPath(data: ResolvePathData): string {
  return resolvePath(
    data.root,
    data.testFileDirectory,
    data.screenshotDirectory,
    data.testFileName,
    `${data.arg}-${data.browserName}-linux${data.ext}`,
  );
}

/** Companion to {@link resolveDockerScreenshotPath} for diff/actual artifacts. */
export function resolveDockerDiffPath(data: ResolvePathData): string {
  return resolvePath(
    data.root,
    data.attachmentsDir,
    data.testFileDirectory,
    data.testFileName,
    `${data.arg}-${data.browserName}-linux${data.ext}`,
  );
}

export interface DockerizedPlaywrightOptions extends PlaywrightProviderOptions {
  /** Container image. Default: pinned `mcr.microsoft.com/playwright` for the installed Playwright version. */
  image?: string;
  containerName?: string;
  /** Log container lease/dedup activity to stderr. */
  debug?: boolean;
}

export function dockerizedPlaywright(
  options: DockerizedPlaywrightOptions = {},
): BrowserProviderOption<DockerizedPlaywrightOptions> {
  return defineBrowserProvider<DockerizedPlaywrightOptions>({
    name: 'dockerized-playwright',
    supportedBrowser: ['chromium', 'firefox', 'webkit'],
    options,
    providerFactory(project) {
      return new DockerizedPlaywrightProvider(project, options);
    },
  });
}

class DockerizedPlaywrightProvider implements BrowserProvider {
  name = 'dockerized-playwright';
  supportsParallelism = true;

  private inner: PlaywrightBrowserProvider;
  private leased = false;
  private dockerReady: Promise<void> | null = null;
  private readonly options: DockerizedPlaywrightOptions;

  constructor(project: TestProject, options: DockerizedPlaywrightOptions) {
    this.options = options;
    this.inner = new PlaywrightBrowserProvider(project, {
      ...options,
      connectOptions: {
        exposeNetwork: '<loopback>',
        ...options.connectOptions,
        wsEndpoint: 'ws://invalid.local:0/__placeholder__',
      },
    });
  }

  get mocker() {
    return this.inner.mocker;
  }

  get initScripts() {
    return this.inner.initScripts;
  }

  getCommandsContext(sessionId: string): Record<string, unknown> {
    return this.inner.getCommandsContext(sessionId);
  }

  getPage(sessionId: string) {
    return this.inner.getPage(sessionId);
  }

  async openPage(
    sessionId: string,
    url: string,
    options: { parallel: boolean },
  ): Promise<void> {
    await this.ensureDocker();
    return this.inner.openPage(sessionId, url, options);
  }

  async getCDPSession(sessionId: string): Promise<CDPSession> {
    await this.ensureDocker();
    return this.inner.getCDPSession(sessionId);
  }

  async close(): Promise<void> {
    try {
      await this.inner.close();
    } finally {
      if (this.leased) {
        this.leased = false;
        await releaseContainer(this.resolveImage(), this.options.debug);
      }
    }
  }

  private resolveImage(): string {
    return (
      this.options.image ?? `mcr.microsoft.com/playwright:v${resolvePlaywrightVersion()}-noble`
    );
  }

  private ensureDocker(): Promise<void> {
    if (this.dockerReady) return this.dockerReady;
    this.dockerReady = (async () => {
      const wsEndpoint = await acquireContainer(this.resolveImage(), this.options.debug);
      this.leased = true;
      const innerOptions = (this.inner as unknown as { options: PlaywrightProviderOptions })
        .options;
      innerOptions.connectOptions!.wsEndpoint = wsEndpoint;
    })();
    return this.dockerReady;
  }
}

// --- shared container registry ---------------------------------------------
// One container per (image tag) per Node process. Multiple BrowserProvider
// instances (e.g. several vitest projects or browser instances) reuse the same
// `playwright run-server` and only pay startup once. Reference-counted so the
// container is stopped after the last provider closes.

interface ContainerLease {
  refs: number;
  name: string;
  ready: Promise<string>;
}

const containers = new Map<string, ContainerLease>();
let signalHandlersInstalled = false;

async function acquireContainer(image: string, debug = false): Promise<string> {
  let lease = containers.get(image);
  if (!lease) {
    const name = `vitest-pw-${process.pid}-${Date.now().toString(36)}`;
    if (debug) console.error(`[dedup] START ${name} for ${image}`);
    lease = {
      refs: 0,
      name,
      ready: (async () => {
        await ensureDockerDaemon();
        await ensureImage(image);
        const hostPort = await getFreePort();
        await startContainer(image, name, hostPort);
        installSignalHandlersOnce();
        await waitForContainerLog(name, /Listening on ws:\/\//, STARTUP_TIMEOUT_MS);
        return `ws://127.0.0.1:${hostPort}/`;
      })(),
    };
    containers.set(image, lease);
  }
  lease.refs += 1;
  if (debug) {
    console.error(`[dedup] ACQUIRE refs=${lease.refs} ${lease.name}`);
  }
  return lease.ready;
}

async function releaseContainer(image: string, debug = false): Promise<void> {
  const lease = containers.get(image);
  if (!lease) return;
  lease.refs -= 1;
  if (debug) {
    console.error(`[dedup] RELEASE refs=${lease.refs} ${lease.name}`);
  }
  if (lease.refs > 0) return;
  containers.delete(image);
  if (debug) console.error(`[dedup] STOP ${lease.name}`);
  try {
    await execFileAsync('docker', ['rm', '-f', lease.name]);
  } catch {
    // container may already be gone
  }
}

function installSignalHandlersOnce(): void {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  const cleanup = () => {
    // best-effort sync cleanup on Ctrl-C; --rm will reap when the daemon notices
    for (const lease of containers.values()) {
      try {
        spawn('docker', ['rm', '-f', lease.name], {
          stdio: 'ignore',
          detached: true,
        }).unref();
      } catch {
        // ignore
      }
    }
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

function resolvePlaywrightVersion(): string {
  const require = createRequire(import.meta.url);
  const pkg = require('playwright/package.json') as { version: string };
  return pkg.version;
}

async function ensureDockerDaemon(): Promise<void> {
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}']);
  } catch (err) {
    const message =
      err instanceof Error && err.message.includes('ENOENT')
        ? 'Docker CLI not found on PATH.'
        : 'Cannot reach the Docker daemon.';
    throw new Error(
      `[dockerized-playwright] ${message} Start Docker Desktop, or switch the browser provider in vitest.config.ts to bypass.`,
    );
  }
}

/**
 * Docker `--platform` for the host architecture. The MS Playwright image is
 * multi-arch; pinning this keeps Docker from running (or a stale cache from
 * keeping) a non-native image under emulation — on Apple Silicon, Rosetta
 * translates an amd64 image's x86 Chromium and makes heavy renders
 * pathologically slow (factor>1 layouts blow the test timeout).
 */
function hostDockerPlatform(): string {
  const arch =
    process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch;
  return `linux/${arch}`;
}

async function ensureImage(image: string): Promise<void> {
  const platform = hostDockerPlatform();
  const wantArch = platform.slice('linux/'.length);
  try {
    const { stdout } = await execFileAsync('docker', [
      'image',
      'inspect',
      image,
      '--format',
      '{{.Architecture}}',
    ]);
    if (stdout.trim() === wantArch) return;
    // Cached image is the wrong architecture (e.g. an amd64 image on an
    // arm64 host — Chromium would run under emulation). Re-pull the native
    // variant; `docker pull --platform` repoints the local tag.
    console.log(
      `[dockerized-playwright] Cached ${image} is ${stdout.trim()}, re-pulling ${wantArch}...`,
    );
  } catch {
    // not present locally
    console.log(`[dockerized-playwright] Pulling ${image} (one-time)...`);
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('docker', ['pull', '--platform', platform, image], {
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`docker pull exited with code ${code}`));
    });
  });
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Could not allocate port')));
      }
    });
  });
}

async function startContainer(image: string, name: string, hostPort: number): Promise<void> {
  await execFileAsync('docker', ['rm', '-f', name]).catch(() => {});
  // Pin the npx-fetched playwright to the host's version. The MS Playwright
  // image only caches browser binaries — the JS package is fetched at run
  // time via `npx`, which without a version pin grabs *latest* from npm and
  // drifts ahead of the host's client, producing handshake errors like
  // "server version: v1.60, client version: v1.59".
  const version = resolvePlaywrightVersion();
  await execFileAsync('docker', [
    'run',
    '--detach',
    '--rm',
    '--name',
    name,
    // Run the host-native image — never an emulated (Rosetta) browser.
    '--platform',
    hostDockerPlatform(),
    '--publish',
    `127.0.0.1:${hostPort}:${SERVER_PORT_IN_CONTAINER}`,
    '--init',
    image,
    'npx',
    '-y',
    `playwright@${version}`,
    'run-server',
    '--host',
    '0.0.0.0',
    '--port',
    String(SERVER_PORT_IN_CONTAINER),
  ]);
}

async function waitForContainerLog(
  containerName: string,
  pattern: RegExp,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['logs', '-f', containerName], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffered = '';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => {
      finish(
        new Error(
          `[dockerized-playwright] Timed out waiting for container '${containerName}' to log ${pattern}. ` +
            `Last output:\n${buffered.slice(-1024)}`,
        ),
      );
    }, timeoutMs);
    const onChunk = (chunk: Buffer | string) => {
      buffered += chunk.toString();
      if (pattern.test(buffered)) finish();
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.once('error', (err) => finish(err));
    child.once('exit', (code) => {
      if (!settled) finish(new Error(`docker logs exited with code ${code} before pattern matched`));
    });
  });
}
