import { spawn, ChildProcess } from 'child_process';
import { existsSync, readFileSync, readdirSync, mkdirSync, createWriteStream, unlinkSync, rmSync } from 'fs';
import { dirname, resolve, join } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import https from 'https';
import AdmZip from 'adm-zip';
import { instanceManager } from './instance-manager.js';
import { downloadWatcher, getSystemDownloadDir } from './download-watcher.js';
import { profileManager, DEFAULT_PROFILE_NAME } from './profile-manager.js';
import { getConfig } from './config.js';
import { allowUnpackedExtensionPath } from './local-guard.js';
import { CodedError } from './types.js';
import type { BrowserInstance } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const EXTENSION_CDN_URL = 'https://moonsurf.sgp1.cdn.digitaloceanspaces.com/chrome-extension-releases/moonsurf-browser-control-latest.zip';

/**
 * Grace period before a newly connected instance that reports no profile name
 * is adopted as the browser we just launched. An extension build older than
 * 2.1.0 has no marker to report, so it must still be adoptable - but a browser
 * that does report one should win the race, otherwise an unrelated reconnect
 * during our launch window gets bound to this profile.
 */
const UNMARKED_ADOPTION_DELAY_MS = 3000;

type BrowserMode = 'chrome' | 'testing' | 'chromium';

type ProfileType = 'chrome' | 'managed';

interface LaunchOptions {
    url?: string;
    headless?: boolean;
    profile?: string;
    mode?: BrowserMode;
    extensions?: string[];
}

interface ProfileInfo {
    directory: string;
    name: string;
}

type BrowserType = 'Chrome' | 'Chrome Canary' | 'Chromium' | 'Chrome for Testing';

interface LaunchedInstance {
    id: string;
    port: number;
    process: ChildProcess;
    userDataDir: string;
    downloadDir: string;
    browserType: BrowserType;
    profile?: string;
    profileType?: ProfileType;
    /** Set by close() so the exit handler can tell a deliberate close from a crash. */
    closing?: boolean;
}

/**
 * Emitted when a launched browser's process exits. The provisioner relaunches
 * autostart profiles from this, which is why `intentional` matters: a browser
 * closed on purpose must stay closed.
 */
export interface InstanceExitEvent {
    instanceId: string;
    profile?: string;
    profileType?: ProfileType;
    intentional: boolean;
}

// Launch result can be either a successful launch or a profile selection request
interface LaunchSuccess {
    type: 'launched';
    id: string;
    port: number;
    warning?: string;
    browserType: BrowserType;
    profile?: string;
    profileType?: ProfileType;
    userDataDir: string;
    downloadDirectory: string;
}

interface ProfileSelectionRequired {
    type: 'profile_selection_required';
    profiles: ProfileInfo[];
    message: string;
}

type LaunchResult = LaunchSuccess | ProfileSelectionRequired;

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `not-found` is the useful one: it is positive proof that no process is using
 * the directory, which is what makes clearing a leftover SingletonLock safe.
 * `failed` (no pkill on the box) must never be read as "nothing is running".
 */
export type KillOutcome = 'killed' | 'not-found' | 'failed';

/**
 * SIGTERM every Chromium running against `dir` - or, without `exact`, against
 * anything below it.
 *
 * This is the only handle on a browser that outlived the server process:
 * supervisord restarts moonsurf-mcp independently of the Chromium children it
 * spawned, and those orphans keep holding their profile's SingletonLock, so a
 * relaunch would fail with PROFILE_RUNNING until they are gone.
 */
export async function killChromiumByUserDataDir(
    dir: string,
    options: { exact?: boolean } = {}
): Promise<KillOutcome> {
    // pkill -f matches an ERE against the whole command line. The trailing
    // boundary keeps --user-data-dir=<...>/research-a from also matching
    // --user-data-dir=<...>/research-a-2.
    const pattern = `--user-data-dir=${escapeRegExp(dir)}${options.exact ? '( |$)' : ''}`;

    return new Promise<KillOutcome>((resolve) => {
        // The `--` is load-bearing: the pattern itself starts with `--`, so
        // without it pkill's option parser rejects the whole invocation with
        // exit 2 and nothing is ever killed.
        const child = spawn('pkill', ['-f', '--', pattern], { stdio: 'ignore' });
        child.on('error', (error) => {
            console.error('[BrowserLauncher] pkill unavailable; cannot terminate unowned browsers:', error);
            resolve('failed');
        });
        // pkill exits 0 when it signalled something, 1 when nothing matched,
        // 2 on a usage error and 3 on a fatal one.
        child.on('exit', (code) => {
            if (code === 0) {
                resolve('killed');
            } else if (code === 1) {
                resolve('not-found');
            } else {
                console.error(`[BrowserLauncher] pkill failed (exit ${code}) for pattern ${pattern}`);
                resolve('failed');
            }
        });
    });
}

class BrowserLauncher {
    private instances = new Map<string, LaunchedInstance>();
    private extensionPath: string;
    private extensionReady: boolean = false;
    private useLocalExtension: boolean = false;
    private launchQueue: Promise<void> = Promise.resolve();
    private exitListeners: Array<(event: InstanceExitEvent) => void> = [];

    constructor() {
        // Use EXTENSION_PATH env var for local development, otherwise download to ~/.moonsurf/extension
        if (process.env.EXTENSION_PATH) {
            this.extensionPath = process.env.EXTENSION_PATH;
            this.useLocalExtension = true;
            console.error(`[BrowserLauncher] Using local extension: ${this.extensionPath}`);
        } else {
            this.extensionPath = join(homedir(), '.moonsurf', 'extension');
        }
    }

    private async downloadFile(url: string, destPath: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const file = createWriteStream(destPath);

            const request = https.get(url, (response) => {
                // Handle redirects
                if (response.statusCode === 301 || response.statusCode === 302) {
                    const redirectUrl = response.headers.location;
                    if (redirectUrl) {
                        file.close();
                        unlinkSync(destPath);
                        this.downloadFile(redirectUrl, destPath).then(resolve).catch(reject);
                        return;
                    }
                }

                if (response.statusCode !== 200) {
                    file.close();
                    unlinkSync(destPath);
                    reject(new Error(`Failed to download: HTTP ${response.statusCode}`));
                    return;
                }

                response.pipe(file);

                file.on('finish', () => {
                    file.close();
                    resolve();
                });
            });

            request.on('error', (err) => {
                file.close();
                if (existsSync(destPath)) {
                    unlinkSync(destPath);
                }
                reject(err);
            });

            file.on('error', (err) => {
                file.close();
                if (existsSync(destPath)) {
                    unlinkSync(destPath);
                }
                reject(err);
            });
        });
    }

    private extractZip(zipPath: string, destDir: string): void {
        const zip = new AdmZip(zipPath);
        zip.extractAllTo(destDir, true);
    }

    async ensureExtension(): Promise<void> {
        if (this.extensionReady) {
            return;
        }

        const moonsurfDir = join(homedir(), '.moonsurf');
        const zipPath = join(moonsurfDir, 'extension.zip');
        const manifestPath = join(this.extensionPath, 'manifest.json');

        // Check if extension already exists
        if (existsSync(manifestPath)) {
            console.error('[BrowserLauncher] Extension already installed');
            this.extensionReady = true;
            return;
        }

        // If using local extension path, don't try to download
        if (this.useLocalExtension) {
            throw new Error(`Local extension not found at ${this.extensionPath}. Build the extension first with: cd chrome-extension && npm run build`);
        }

        console.error('[BrowserLauncher] Downloading extension from CDN...');

        // Ensure ~/.moonsurf directory exists
        if (!existsSync(moonsurfDir)) {
            mkdirSync(moonsurfDir, { recursive: true });
        }

        // Clean up any existing extension directory
        if (existsSync(this.extensionPath)) {
            rmSync(this.extensionPath, { recursive: true, force: true });
        }

        try {
            // Download the zip file
            await this.downloadFile(EXTENSION_CDN_URL, zipPath);
            console.error('[BrowserLauncher] Download complete, extracting...');

            // Create extension directory
            mkdirSync(this.extensionPath, { recursive: true });

            // Extract the zip
            this.extractZip(zipPath, this.extensionPath);

            // Clean up zip file
            unlinkSync(zipPath);

            // Verify extraction
            if (!existsSync(manifestPath)) {
                throw new Error('Extension extraction failed: manifest.json not found');
            }

            console.error('[BrowserLauncher] Extension installed successfully');
            this.extensionReady = true;
        } catch (error) {
            // Clean up on failure
            if (existsSync(zipPath)) {
                unlinkSync(zipPath);
            }
            if (existsSync(this.extensionPath)) {
                rmSync(this.extensionPath, { recursive: true, force: true });
            }
            throw new Error(`Failed to download/install extension: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    private findChromeForTesting(): string | null {
        const platform = process.platform;
        const possiblePaths: string[] = [];

        if (platform === 'darwin') {
            const tmpDir = '/tmp/chrome-for-testing/chrome';
            if (existsSync(tmpDir)) {
                const versions = readdirSync(tmpDir).filter(f => f.startsWith('mac'));
                for (const version of versions) {
                    possiblePaths.push(join(tmpDir, version, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'));
                    possiblePaths.push(join(tmpDir, version, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'));
                }
            }
            const homeDir = homedir();
            const puppeteerCache = join(homeDir, '.cache', 'puppeteer', 'chrome');
            if (existsSync(puppeteerCache)) {
                const versions = readdirSync(puppeteerCache).filter(f => f.startsWith('mac'));
                for (const version of versions) {
                    possiblePaths.push(join(puppeteerCache, version, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'));
                    possiblePaths.push(join(puppeteerCache, version, 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'));
                }
            }
            possiblePaths.push('/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
        } else if (platform === 'linux') {
            possiblePaths.push('/opt/chrome-for-testing/chrome');
            const homeDir = homedir();
            const puppeteerCache = join(homeDir, '.cache', 'puppeteer', 'chrome');
            if (existsSync(puppeteerCache)) {
                const versions = readdirSync(puppeteerCache).filter(f => f.startsWith('linux'));
                for (const version of versions) {
                    possiblePaths.push(join(puppeteerCache, version, 'chrome-linux64/chrome'));
                }
            }
        } else if (platform === 'win32') {
            possiblePaths.push('C:\\Program Files\\Google\\Chrome for Testing\\Application\\chrome.exe');
        }

        for (const path of possiblePaths) {
            if (existsSync(path)) {
                return path;
            }
        }
        return null;
    }

    private findRegularChrome(): { path: string; type: BrowserType } | null {
        const platform = process.platform;

        const chromePaths: { path: string; type: BrowserType }[] = [];

        if (platform === 'darwin') {
            chromePaths.push(
                { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', type: 'Chrome' },
                { path: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary', type: 'Chrome Canary' },
                { path: '/Applications/Chromium.app/Contents/MacOS/Chromium', type: 'Chromium' },
            );
        } else if (platform === 'linux') {
            chromePaths.push(
                { path: '/usr/bin/google-chrome', type: 'Chrome' },
                { path: '/usr/bin/google-chrome-stable', type: 'Chrome' },
                { path: '/usr/bin/chromium', type: 'Chromium' },
                { path: '/usr/bin/chromium-browser', type: 'Chromium' },
            );
        } else if (platform === 'win32') {
            chromePaths.push(
                { path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', type: 'Chrome' },
                { path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', type: 'Chrome' },
            );
        }

        for (const { path, type } of chromePaths) {
            if (existsSync(path)) {
                return { path, type };
            }
        }
        return null;
    }

    private findChromium(): string | null {
        const platform = process.platform;
        const possiblePaths: string[] = [];

        if (platform === 'darwin') {
            possiblePaths.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
        } else if (platform === 'linux') {
            possiblePaths.push(
                '/usr/bin/chromium',
                '/usr/bin/chromium-browser',
                '/snap/bin/chromium',
            );
        } else if (platform === 'win32') {
            possiblePaths.push(
                'C:\\Program Files\\Chromium\\Application\\chrome.exe',
                'C:\\Program Files (x86)\\Chromium\\Application\\chrome.exe',
            );
        }

        for (const path of possiblePaths) {
            if (existsSync(path)) {
                return path;
            }
        }
        return null;
    }

    private getChromeUserDataDir(): string {
        const platform = process.platform;
        const home = homedir();

        const userDataDirs: Record<string, string> = {
            darwin: join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
            linux: join(home, '.config', 'google-chrome'),
            win32: join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data'),
        };

        const dir = userDataDirs[platform];
        if (!dir || !existsSync(dir)) {
            throw new Error(`Chrome user data directory not found for platform: ${platform}`);
        }

        return dir;
    }

    listProfiles(): ProfileInfo[] {
        try {
            const userDataDir = this.getChromeUserDataDir();
            const localStatePath = join(userDataDir, 'Local State');

            if (!existsSync(localStatePath)) {
                return [];
            }

            const localState = JSON.parse(readFileSync(localStatePath, 'utf-8'));
            const profileInfoCache = localState.profile?.info_cache || {};

            const profiles: ProfileInfo[] = [];
            for (const [directory, info] of Object.entries(profileInfoCache)) {
                const profileInfo = info as { name?: string };
                profiles.push({
                    directory,
                    name: profileInfo.name || directory,
                });
            }

            return profiles;
        } catch (error) {
            console.error('[BrowserLauncher] Error reading Chrome profiles:', error);
            return [];
        }
    }

    // Resolve profile by name or directory
    private resolveProfile(profileInput: string): ProfileInfo | null {
        const profiles = this.listProfiles();
        return profiles.find(p =>
            p.directory === profileInput ||
            p.name.toLowerCase() === profileInput.toLowerCase()
        ) || null;
    }

    private parseToolContent(result: unknown): unknown {
        if (typeof result === 'object' && result !== null && 'content' in result) {
            const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
            const text = content?.find(item => item.type === 'text' && item.text)?.text;
            if (text) {
                try {
                    return JSON.parse(text);
                } catch {
                    return text;
                }
            }
        }

        return result;
    }

    private getTabId(result: unknown): number | undefined {
        const parsed = this.parseToolContent(result);
        if (typeof parsed === 'object' && parsed !== null && 'tabId' in parsed) {
            const tabId = (parsed as { tabId?: unknown }).tabId;
            return typeof tabId === 'number' ? tabId : undefined;
        }
        return undefined;
    }

    private async closeStartupBlankTabs(instanceId: string, keepTabId?: number): Promise<void> {
        const result = await instanceManager.callTool(instanceId, 'browser_tab_list', {});
        const parsed = this.parseToolContent(result);

        if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { tabs?: unknown }).tabs)) {
            return;
        }

        const tabs = (parsed as { tabs: Array<{ id?: number; url?: string }> }).tabs;
        for (const tab of tabs) {
            if (tab.id === undefined || tab.id === keepTabId) {
                continue;
            }

            if (tab.url === 'about:blank' || tab.url === 'chrome://newtab/') {
                try {
                    await instanceManager.callTool(instanceId, 'browser_tab_close', { tabId: tab.id });
                } catch (error) {
                    console.error(`[BrowserLauncher] Failed to close startup tab ${tab.id}:`, error);
                }
            }
        }
    }

    /**
     * Launches are serialized: the instance discovery below is a before/after
     * diff of connected instances, so two concurrent launches would each be
     * able to adopt the other's browser. The extension-reported profile name
     * removes the ambiguity for good; until then this mutex is what makes
     * parallel launch requests safe.
     */
    async launch(options: LaunchOptions = {}): Promise<LaunchResult> {
        // Last line of defence for MOONSURF_BROWSER_LAUNCH=off; the callers
        // (MCP handler, task auto-launch, provisioner) check it first.
        if (!getConfig().browser.launchEnabled) {
            throw new CodedError('BROWSER_LAUNCH_OFF', 'This server does not start browsers (MOONSURF_BROWSER_LAUNCH=off).');
        }
        const result = this.launchQueue.then(
            () => this.launchInternal(options),
            () => this.launchInternal(options),
        );
        this.launchQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private async launchInternal(options: LaunchOptions = {}): Promise<LaunchResult> {
        // Validate options
        if (options.profile && options.mode === 'testing') {
            throw new Error('Profile option is not valid with testing mode.');
        }
        if (options.headless && options.mode !== 'chromium') {
            throw new Error('Headless option is only valid with chromium mode.');
        }
        if (options.extensions && options.extensions.length > 0 && options.mode === 'chrome') {
            throw new Error('Extensions option is only valid with testing or chromium mode.');
        }

        this.enforceInstanceCap();

        // Determine effective mode
        let mode: BrowserMode = options.mode || 'chrome';

        // A profile without an explicit mode means a Chrome profile when the
        // host Chrome actually has one by that name (desktop back-compat);
        // otherwise it is a managed chromium profile. In the container
        // listProfiles() is always empty, so it always resolves to managed.
        if (options.profile && !options.mode) {
            mode = this.resolveProfile(options.profile) ? 'chrome' : 'chromium';
        }

        // If no mode specified and no profile, check available profiles for chrome mode
        if (!options.mode && !options.profile && mode === 'chrome') {
            const profiles = this.listProfiles();
            if (profiles.length > 1) {
                return {
                    type: 'profile_selection_required',
                    profiles,
                    message: 'Multiple Chrome profiles found. Please specify which profile to use, or use mode: "testing" or "chromium".',
                };
            } else if (profiles.length === 0) {
                // No profiles available, default to testing mode
                mode = 'testing';
            }
        }

        let chromePath: string;
        let browserType: BrowserType;
        let userDataDir: string;
        let resolvedProfile: ProfileInfo | undefined;
        let managedProfile: string | undefined;
        let warning: string | undefined;
        let autoLoadExtension = false;

        switch (mode) {
            case 'chrome': {
                // Use Chrome with existing profile
                const result = this.findRegularChrome();
                if (!result) {
                    throw new Error('Chrome not found. Please install Google Chrome.');
                }
                chromePath = result.path;
                browserType = result.type;

                // Resolve profile
                if (options.profile) {
                    const matched = this.resolveProfile(options.profile);
                    if (!matched) {
                        const profiles = this.listProfiles();
                        throw new Error(`Profile "${options.profile}" not found. Available profiles: ${profiles.map(p => p.name).join(', ')}`);
                    }
                    resolvedProfile = matched;
                } else {
                    // Auto-select single profile
                    const profiles = this.listProfiles();
                    if (profiles.length === 1) {
                        resolvedProfile = profiles[0];
                        console.error(`[BrowserLauncher] Auto-selected single profile: ${resolvedProfile.name}`);
                    }
                }

                if (resolvedProfile) {
                    userDataDir = this.getChromeUserDataDir();
                    warning = `Using profile "${resolvedProfile.name}". Ensure extension is manually installed via chrome://extensions.`;
                } else {
                    throw new Error('No Chrome profile available. Use mode: "testing" or "chromium" instead.');
                }
                break;
            }

            case 'testing': {
                // Use Chrome for Testing with temporary profile
                const testingPath = this.findChromeForTesting();
                if (!testingPath) {
                    throw new Error('Chrome for Testing not found. Install with: npx @puppeteer/browsers install chrome@stable --path /tmp/chrome-for-testing');
                }
                chromePath = testingPath;
                browserType = 'Chrome for Testing';
                userDataDir = `/tmp/moonsurf-${Date.now()}`;
                autoLoadExtension = true;
                break;
            }

            case 'chromium': {
                // Use Chromium with a named, persistent managed profile
                const chromiumPath = this.findChromium();
                if (!chromiumPath) {
                    throw new Error('Chromium not found. Please install Chromium.');
                }
                chromePath = chromiumPath;
                browserType = 'Chromium';

                managedProfile = options.profile || DEFAULT_PROFILE_NAME;
                profileManager.validateName(managedProfile);

                // Fail fast instead of spending 30s waiting for an extension
                // that will never connect: Chromium refuses to start a second
                // process on a user-data-dir it already owns. The
                // extension-reported side of this check also catches browsers
                // this server did not spawn - orphans that outlived an
                // moonsurf-mcp restart and reconnected.
                const runningId = this.getManagedProfileInstanceId(managedProfile);
                if (runningId) {
                    throw new CodedError(
                        'PROFILE_RUNNING',
                        `Profile "${managedProfile}" is already running as instance ${runningId}. Close it first or target another profile.`
                    );
                }

                // Launching does not create. A profile is only useful after a
                // human logs it into its own SellerSprite account over VNC, so
                // silently conjuring one on a typo'd name yields a browser that
                // looks fine and can never do the work - and, on desktop, turns
                // a mistyped Chrome profile into an empty Chromium profile where
                // it used to error. Creation stays explicit via profile_create.
                if (!profileManager.exists(managedProfile)) {
                    const available = profileManager.listManagedProfiles().map(p => p.name);
                    throw new CodedError(
                        'PROFILE_NOT_FOUND',
                        `Profile "${managedProfile}" does not exist. Available: ${available.join(', ') || '(none)'}. Create it with browser_instance action:profile_create.`
                    );
                }
                // Never ~/.moonsurf itself: that directory also holds
                // extension/ and staged-extensions/, and reusing it as a
                // user-data-dir is what capped the container at two browsers.
                userDataDir = profileManager.prepareForLaunch(managedProfile);
                autoLoadExtension = true;
                break;
            }
        }

        // A managed profile downloads into its own subdirectory (except
        // `default`, which stays on the shared root - see getDownloadDir).
        // downloadWatcher keys one watcher per instance but watches whatever
        // directory it is given, so pointing several instances at one directory
        // makes every watcher report every other browser's files as its own.
        const downloadDir = managedProfile
            ? profileManager.getDownloadDir(managedProfile)
            : getSystemDownloadDir();

        // Capture existing instance IDs before launch
        const existingInstanceIds = new Set(
            instanceManager.getConnectedInstances().map(i => i.id)
        );

        const args: string[] = [];

        // Set user data directory
        args.push(`--user-data-dir=${userDataDir}`);

        // Set profile directory for Chrome mode
        if (resolvedProfile) {
            args.push(`--profile-directory=${resolvedProfile.directory}`);
        }

        // Auto-load extension for testing and chromium modes
        if (autoLoadExtension) {
            // Ensure extension is downloaded and ready
            await this.ensureExtension();

            // Managed profiles load their own stamped copy so the extension can
            // report which profile it belongs to at registration. Staging has
            // to happen here rather than in prepareForLaunch: the canonical
            // extension may still be downloading at that point.
            let moonsurfExtensionPath = this.extensionPath;
            if (managedProfile) {
                try {
                    moonsurfExtensionPath = profileManager.stageExtension(managedProfile, this.extensionPath);
                } catch (error) {
                    // Identity goes dormant (the instance registers without a
                    // profileName) instead of the launch failing outright.
                    console.error(`[BrowserLauncher] Could not stage extension for profile "${managedProfile}", falling back to the shared copy:`, error);
                }
            }

            const additionalExtensions = (options.extensions || []).filter(ext => existsSync(ext));
            // External extensions the container sanitized once at start. They
            // are profile-independent, so every managed profile loads the same
            // shared copies. Moonsurf's own extension stays first in the list:
            // --load-extension is all-or-nothing, and a rejected entry takes
            // the control extension down with it.
            const externalExtensions = managedProfile ? this.getStagedExternalExtensions() : [];
            const allExtensions = [moonsurfExtensionPath, ...additionalExtensions, ...externalExtensions];
            // The local guard only accepts known extension origins; an
            // unpacked copy's id comes from its path.
            allowUnpackedExtensionPath(moonsurfExtensionPath);
            args.push(`--load-extension=${allExtensions.join(',')}`);
            args.push(`--disable-extensions-except=${allExtensions.join(',')}`);

            if (additionalExtensions.length > 0) {
                console.error(`[BrowserLauncher] Loading ${additionalExtensions.length} additional extension(s)`);
            }
            if (externalExtensions.length > 0) {
                console.error(`[BrowserLauncher] Loading ${externalExtensions.length} staged external extension(s)`);
            }
        }

        args.push(
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-default-apps',
            '--disable-popup-blocking',
            '--disable-translate',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--disable-device-discovery-notifications',
        );

        // Add Linux-specific flags for containerized environments
        if (process.platform === 'linux') {
            args.push(
                '--no-sandbox',
                '--disable-dev-shm-usage',
            );

            // The container detects its GPU once at start and passes the
            // resulting switches through supervisord. They replace the blanket
            // --disable-gpu rather than joining it: the detected set may enable
            // acceleration, and a browser that cannot bring up its GPU process
            // crash-loops it, which takes the extension service worker with it
            // and leaves a browser that never registers.
            const gpuFlags = mode === 'chromium' ? (process.env.CHROMIUM_GPU_FLAGS ?? '').trim() : '';
            if (gpuFlags) {
                args.push(...gpuFlags.split(/\s+/));
            } else {
                args.push('--disable-gpu');
            }
        }

        // Headless only for chromium mode
        if (options.headless && mode === 'chromium') {
            args.push('--headless=new');
        }

        // Start on a controlled blank page, then create the usable first tab
        // after the extension registers. Passing a requested URL directly to
        // Chrome can race with extension startup and make the launcher miss
        // the already-opened tab.
        const targetUrl = options.url;
        args.push('about:blank');

        console.error(`[BrowserLauncher] Mode: ${mode}`);
        console.error(`[BrowserLauncher] Launching: ${chromePath}`);
        console.error(`[BrowserLauncher] Browser type: ${browserType}`);
        console.error(`[BrowserLauncher] Profile: ${resolvedProfile?.name || managedProfile || '(temporary)'}`);
        console.error(`[BrowserLauncher] User data dir: ${userDataDir}`);
        console.error(`[BrowserLauncher] Download dir: ${downloadDir}`);
        console.error(`[BrowserLauncher] Extension auto-load: ${autoLoadExtension ? 'Yes' : 'No (manual install required)'}`);
        console.error(`[BrowserLauncher] Headless: ${options.headless ? 'Yes' : 'No'}`);

        const chromeProcess = spawn(chromePath, args, {
            detached: false,
            stdio: 'ignore',
        });

        // Wait for a NEW connected instance (not in existingInstanceIds)
        console.error(`[BrowserLauncher] Waiting for extension to connect...`);

        let newInstance: BrowserInstance | null = null;
        const startTime = Date.now();
        const timeout = 30000;
        // Instances that appeared without an identity marker, and when.
        const unmarkedFirstSeen = new Map<string, number>();

        while (Date.now() - startTime < timeout) {
            // Check if process died
            if (chromeProcess.killed || chromeProcess.exitCode !== null) {
                throw new Error('Browser process exited before extension connected');
            }

            const connected = instanceManager.getConnectedInstances();
            for (const inst of connected) {
                if (existingInstanceIds.has(inst.id)) {
                    continue;
                }

                if (!managedProfile || inst.profileName === managedProfile) {
                    newInstance = inst;
                    break;
                }

                // A new instance reporting a different profile is somebody
                // else's browser reconnecting - adopting it is exactly the
                // mix-up the marker exists to prevent.
                if (inst.profileName !== undefined) {
                    continue;
                }

                const firstSeen = unmarkedFirstSeen.get(inst.id) ?? Date.now();
                unmarkedFirstSeen.set(inst.id, firstSeen);
                if (Date.now() - firstSeen >= UNMARKED_ADOPTION_DELAY_MS) {
                    console.error(`[BrowserLauncher] Instance ${inst.id} connected without an identity marker; adopting it for profile "${managedProfile}" (extension build predates profile reporting)`);
                    newInstance = inst;
                    break;
                }
            }
            if (newInstance) break;
            await new Promise(r => setTimeout(r, 100)); // Poll every 100ms
        }

        if (!newInstance) {
            chromeProcess.kill('SIGTERM');
            throw new Error('Browser launched but extension failed to connect within 30 seconds');
        }

        console.error(`[BrowserLauncher] Extension connected: ${newInstance.id}, Port: ${newInstance.port}, Reported profile: ${newInstance.profileName ?? '(none)'}`);

        // Create exactly one usable first tab after the extension is connected
        // and the instance is known. Use tab creation instead of CDP navigation
        // because the startup active tab may be chrome://newtab/, which CDP
        // intentionally cannot access. If no URL is requested, keep the browser
        // on about:blank so task command 0 owns navigation.
        try {
            const openResult = await instanceManager.callTool(newInstance.id, 'browser_tab_new', {
                url: targetUrl || 'about:blank',
            });
            await this.closeStartupBlankTabs(newInstance.id, this.getTabId(openResult));
        } catch (error) {
            chromeProcess.kill('SIGTERM');
            throw new Error(`Browser connected but failed to open start URL: ${error instanceof Error ? error.message : String(error)}`);
        }

        // Set up process event handlers with actual instance ID
        chromeProcess.on('error', (error) => {
            console.error(`[BrowserLauncher] Process error for ${newInstance!.id}:`, error);
            this.cleanup(newInstance!.id);
        });

        chromeProcess.on('exit', (code) => {
            console.error(`[BrowserLauncher] Process exited for ${newInstance!.id} with code ${code}`);
            const exited = this.instances.get(newInstance!.id);
            this.cleanup(newInstance!.id);
            this.emitExit({
                instanceId: newInstance!.id,
                profile: exited?.profile,
                profileType: exited?.profileType,
                intentional: exited?.closing === true,
            });
        });

        // Start download directory watcher
        await downloadWatcher.watchDirectory(newInstance.id, downloadDir);

        // Store instance with actual ID from extension
        this.instances.set(newInstance.id, {
            id: newInstance.id,
            port: newInstance.port,
            process: chromeProcess,
            userDataDir,
            downloadDir,
            browserType,
            profile: resolvedProfile?.name || managedProfile,
            profileType: resolvedProfile ? 'chrome' : (managedProfile ? 'managed' : undefined),
        });

        return {
            type: 'launched',
            id: newInstance.id,
            port: newInstance.port,
            warning,
            browserType,
            profile: resolvedProfile?.name || managedProfile,
            profileType: resolvedProfile ? 'chrome' : (managedProfile ? 'managed' : undefined),
            userDataDir,
            downloadDirectory: downloadDir,
        };
    }

    async close(instanceId: string): Promise<boolean> {
        const instance = this.instances.get(instanceId);
        if (!instance) {
            // A browser that outlived the server process has no handle here,
            // but it still holds its profile's SingletonLock - unregistering
            // alone would leave that profile unlaunchable until someone kills
            // the process by hand.
            const killed = await this.closeUnownedInstance(instanceId);
            instanceManager.unregister(instanceId);
            return killed;
        }

        console.error(`[BrowserLauncher] Closing instance: ${instanceId}`);

        // Marked before the signal so the exit handler reports a deliberate
        // close; the provisioner relaunches crashes, not closes.
        instance.closing = true;

        if (instance.process && !instance.process.killed) {
            instance.process.kill('SIGTERM');

            setTimeout(() => {
                if (instance.process && !instance.process.killed) {
                    instance.process.kill('SIGKILL');
                }
            }, 5000);
        }

        this.cleanup(instanceId);
        return true;
    }

    /**
     * Terminate a browser this server did not spawn, addressed by the profile
     * its extension reported. Without the reported identity there is nothing to
     * match on, so the instance is only unregistered.
     */
    private async closeUnownedInstance(instanceId: string): Promise<boolean> {
        const reportedProfile = instanceManager.getInstance(instanceId)?.profileName;
        if (!reportedProfile || !profileManager.exists(reportedProfile)) {
            return false;
        }

        const userDataDir = profileManager.getUserDataDir(reportedProfile);
        const outcome = await killChromiumByUserDataDir(userDataDir, { exact: true });
        console.error(`[BrowserLauncher] ${outcome === 'killed' ? 'Terminated' : 'Found no'} unowned browser for profile "${reportedProfile}" (${userDataDir})`);
        return outcome === 'killed';
    }

    private cleanup(instanceId: string): void {
        downloadWatcher.stopWatching(instanceId);
        this.instances.delete(instanceId);
        instanceManager.unregister(instanceId);
    }

    /** Notified when a launched browser's process exits (see InstanceExitEvent). */
    onInstanceExit(listener: (event: InstanceExitEvent) => void): void {
        this.exitListeners.push(listener);
    }

    private emitExit(event: InstanceExitEvent): void {
        for (const listener of this.exitListeners) {
            try {
                listener(event);
            } catch (error) {
                console.error('[BrowserLauncher] Instance exit listener failed:', error);
            }
        }
    }

    /**
     * External extensions already sanitized into ~/.moonsurf/staged-extensions
     * by the container's stage-extensions.sh (manifest keys Chromium rejects
     * from an unpacked extension are stripped there). Empty everywhere else.
     */
    private getStagedExternalExtensions(): string[] {
        const stageDir = join(homedir(), '.moonsurf', 'staged-extensions');
        if (!existsSync(stageDir)) {
            return [];
        }

        try {
            return readdirSync(stageDir, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && existsSync(join(stageDir, entry.name, 'manifest.json')))
                .map(entry => join(stageDir, entry.name));
        } catch (error) {
            console.error('[BrowserLauncher] Could not read staged external extensions:', error);
            return [];
        }
    }

    getInstances(): LaunchedInstance[] {
        return Array.from(this.instances.values());
    }

    getInstanceInfo(instanceId: string): { profile?: string; profileType?: ProfileType; browserType: BrowserType; downloadDirectory: string } | null {
        const instance = this.instances.get(instanceId);
        if (!instance) {
            return null;
        }
        return {
            profile: instance.profile,
            profileType: instance.profileType,
            browserType: instance.browserType,
            downloadDirectory: instance.downloadDir,
        };
    }

    /**
     * Instance id of the browser running a managed profile, or null.
     * Launcher bookkeeping first (it knows the profile even for an extension
     * too old to report one), then the extension-reported identity, which is
     * the only source that survives a service-worker or server restart.
     */
    getManagedProfileInstanceId(profileName: string): string | null {
        const owned = this.findInstanceByManagedProfile(profileName);
        if (owned) {
            return owned.id;
        }
        return instanceManager.getInstancesByProfile(profileName)[0]?.id ?? null;
    }

    private findInstanceByManagedProfile(profileName: string): LaunchedInstance | null {
        for (const instance of this.instances.values()) {
            if (instance.profileType === 'managed' && instance.profile === profileName) {
                return instance;
            }
        }
        return null;
    }

    /**
     * Counts every browser the server knows about, not just the ones it
     * spawned: the container's own Chromium registers through the extension
     * too, and it consumes the same CPU and RAM the cap exists to protect.
     */
    private enforceInstanceCap(): void {
        const max = getConfig().browser.maxInstances;
        const running = new Set<string>(this.instances.keys());
        for (const instance of instanceManager.getConnectedInstances()) {
            running.add(instance.id);
        }

        if (running.size >= max) {
            throw new CodedError(
                'MAX_INSTANCES_REACHED',
                `Instance limit reached: ${running.size}/${max} browsers running. Close one or raise MAX_BROWSER_INSTANCES.`
            );
        }
    }

    /**
     * Where a given instance's downloads land. Without an instance this can
     * only be the shared root, so callers that have an id should pass it -
     * reporting the root for a profile that downloads into a subdirectory sends
     * whoever is looking for the file to the wrong place.
     *
     * The extension-reported profile is the fallback for a browser this server
     * did not spawn (an orphan that reconnected after a restart): its name is
     * the only thing left to derive the directory from.
     */
    getDownloadDirectory(instanceId?: string): string {
        if (!instanceId) {
            return getSystemDownloadDir();
        }

        const owned = this.instances.get(instanceId);
        if (owned) {
            return owned.downloadDir;
        }

        const reportedProfile = instanceManager.getInstance(instanceId)?.profileName;
        if (reportedProfile && profileManager.exists(reportedProfile)) {
            return profileManager.getDownloadDir(reportedProfile);
        }

        return getSystemDownloadDir();
    }
}

export const browserLauncher = new BrowserLauncher();
