/**
 * Startup provisioning of managed profiles.
 *
 * The container used to start exactly one Chromium from supervisord
 * ([program:chromium] + start-chromium.sh) against ~/.moonsurf/chromium-profile,
 * while the MCP server owned every other browser. Two owners meant a restart
 * brought back only that one browser, and the supervisord one was invisible to
 * the launcher's bookkeeping. This module makes the MCP server the single owner:
 * it adopts the legacy directory as the `default` profile, clears browsers
 * orphaned by a moonsurf-mcp restart, and starts the profiles the deployment
 * declares - then keeps them running.
 */

import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { browserLauncher, killChromiumByUserDataDir } from './browser-launcher.js';
import type { InstanceExitEvent, KillOutcome } from './browser-launcher.js';
import { profileManager } from './profile-manager.js';
import { CodedError } from './types.js';
import { getConfig } from './config.js';

const DISPLAY_WAIT_TIMEOUT_MS = 60000;
const DISPLAY_POLL_INTERVAL_MS = 1000;

/** How long a SIGTERMed browser gets to exit before we stop waiting for it. */
const KILL_SETTLE_TIMEOUT_MS = 15000;
const KILL_POLL_INTERVAL_MS = 500;

const LAUNCH_ATTEMPTS = 3;
const LAUNCH_RETRY_DELAY_MS = 5000;

const RELAUNCH_BASE_DELAY_MS = 5000;
const RELAUNCH_MAX_DELAY_MS = 60000;
const RELAUNCH_MAX_ATTEMPTS = 5;

/** A browser that ran at least this long counts as healthy, resetting backoff. */
const STABLE_RUN_MS = 60000;

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

class ProfileProvisioner {
    private autostart = new Set<string>();
    private relaunchAttempts = new Map<string, number>();
    private relaunchTimers = new Map<string, NodeJS.Timeout>();
    private lastLaunchedAt = new Map<string, number>();
    private shuttingDown = false;
    private started = false;

    async start(): Promise<void> {
        if (this.started) {
            return;
        }
        this.started = true;

        // MOONSURF_BROWSER_LAUNCH=off (Moonsurf Desktop): the person's own
        // Chrome is the only browser. Skip everything, including the legacy
        // adoption, which kills browsers using the old profile folder.
        if (!getConfig().browser.launchEnabled) {
            console.error('[Provisioner] Browser launch is off (MOONSURF_BROWSER_LAUNCH=off); not provisioning profiles');
            return;
        }

        await this.adoptLegacyProfile();

        this.autostart = this.resolveAutostartProfiles();
        if (this.autostart.size === 0) {
            // Desktop installs land here: nothing declares an autostart profile,
            // so the provisioner must not kill browsers or launch anything.
            console.error('[Provisioner] No autostart profiles configured; nothing to provision');
            return;
        }

        console.error(`[Provisioner] Autostart profiles: ${[...this.autostart].join(', ')}`);

        const sweep = await this.killOrphans();
        await this.waitForDisplay();

        browserLauncher.onInstanceExit(event => this.handleInstanceExit(event));
        // SIGTERM only: supervisord and docker stop with it, and its handler is
        // already owned by the HTTP server. Listening for SIGINT here would
        // suppress Node's default Ctrl-C exit for anyone running this in a
        // terminal, which is a steep price for a signal the container never sends.
        process.on('SIGTERM', () => { this.shuttingDown = true; });

        // Sequential: launch() is serialized by its own mutex anyway, and a
        // failing profile should not delay the next one behind a shared queue.
        for (const name of this.autostart) {
            if (sweep === 'not-found') {
                this.clearLockFromPreviousContainer(name);
            }
            await this.launchProfile(name);
        }
    }

    /**
     * A container restart leaves each profile's SingletonLock behind, naming a
     * pid from the previous PID namespace. In a fresh container those low pids
     * belong to supervisord and node, so the launcher's liveness check reads the
     * lock as held and refuses the profile with PROFILE_RUNNING - forever.
     *
     * Only called when the sweep above proved nothing is using the profiles
     * tree, and skipped if a browser has meanwhile claimed the profile (a task
     * submitted during startup can auto-launch one).
     */
    private clearLockFromPreviousContainer(name: string): void {
        if (browserLauncher.getManagedProfileInstanceId(name) !== null) {
            return;
        }
        if (!profileManager.exists(name)) {
            return;
        }
        profileManager.clearSingletonFiles(profileManager.getUserDataDir(name));
    }

    /**
     * Rename ~/.moonsurf/chromium-profile to profiles/default/user-data. That
     * directory holds the only manually established SellerSprite session, so
     * the kill below is what makes the rename safe.
     */
    private async adoptLegacyProfile(): Promise<void> {
        const legacy = profileManager.getLegacyUserDataDir();
        if (!existsSync(legacy)) {
            return;
        }

        const outcome = await this.terminateBrowsersUsing(legacy, { exact: true });
        if (outcome === 'not-found') {
            // Proven unused, so the lock in there is from the container that
            // ran the old supervisord Chromium. Left in place, its recycled pid
            // reads as live and migrateLegacy() refuses - which would silently
            // leave the only logged-in profile behind and start `default` blank.
            profileManager.clearSingletonFiles(legacy);
        }

        profileManager.migrateLegacy();
    }

    /**
     * SIGTERM everything using `dir` and wait for it to actually go. The poll
     * re-signals rather than inspecting pids: a browser that has not exited yet
     * still matches, so `not-found` doubles as proof that the directory is free.
     */
    private async terminateBrowsersUsing(dir: string, options: { exact?: boolean } = {}): Promise<KillOutcome> {
        const first = await killChromiumByUserDataDir(dir, options);
        if (first !== 'killed') {
            return first;
        }

        console.error(`[Provisioner] Terminating browsers still using ${dir}`);
        const deadline = Date.now() + KILL_SETTLE_TIMEOUT_MS;
        while (Date.now() < deadline) {
            await delay(KILL_POLL_INTERVAL_MS);
            const outcome = await killChromiumByUserDataDir(dir, options);
            if (outcome !== 'killed') {
                return outcome;
            }
        }

        console.error(`[Provisioner] Browsers using ${dir} did not exit within ${KILL_SETTLE_TIMEOUT_MS / 1000}s`);
        return 'killed';
    }

    /**
     * MOONSURF_AUTOSTART_PROFILES (comma-separated) union the profiles whose
     * profile.json says autostart. The env is how a deployment declares its
     * fixed profile set; the metadata is how a profile keeps autostarting once
     * provisioned - notably `default`, which migrateLegacy() marks.
     */
    private resolveAutostartProfiles(): Set<string> {
        const names = new Set<string>();

        for (const raw of (process.env.MOONSURF_AUTOSTART_PROFILES || '').split(',')) {
            const name = raw.trim();
            if (!name) {
                continue;
            }
            try {
                profileManager.validateName(name);
                names.add(name);
            } catch (error) {
                console.error(`[Provisioner] Ignoring invalid profile name in MOONSURF_AUTOSTART_PROFILES: ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        for (const profile of profileManager.listManagedProfiles()) {
            if (profile.autostart) {
                names.add(profile.name);
            }
        }

        return names;
    }

    /**
     * supervisord restarts moonsurf-mcp on its own, and the Chromium processes
     * it spawned survive as orphans this process has no handle on. They keep
     * holding their profile's SingletonLock, so every relaunch below would fail
     * with PROFILE_RUNNING. Blunt but correct: any in-flight task on such a
     * browser fails with INSTANCE_DISCONNECTED, which is the existing behaviour
     * for a browser that goes away.
     */
    private async killOrphans(): Promise<KillOutcome> {
        return this.terminateBrowsersUsing(profileManager.getProfilesRoot());
    }

    /**
     * Chromium exits immediately when the X server is not up. supervisord starts
     * KasmVNC and this process together, so the first launch would otherwise
     * lose that race on every container start.
     */
    private async waitForDisplay(): Promise<void> {
        const display = process.env.DISPLAY;
        if (process.platform !== 'linux' || !display) {
            return;
        }

        const deadline = Date.now() + DISPLAY_WAIT_TIMEOUT_MS;
        while (Date.now() < deadline) {
            if (await isDisplayReady(display)) {
                return;
            }
            await delay(DISPLAY_POLL_INTERVAL_MS);
        }

        console.error(`[Provisioner] X display ${display} not ready after ${DISPLAY_WAIT_TIMEOUT_MS / 1000}s; launching anyway`);
    }

    private async launchProfile(name: string): Promise<boolean> {
        // Created empty when absent: the deployment declares its profile set,
        // and a human logs each one in once over VNC (there is no seeding).
        profileManager.ensureProfile(name, { autostart: true });

        for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt++) {
            try {
                const result = await browserLauncher.launch({ mode: 'chromium', profile: name });
                if (result.type === 'launched') {
                    console.error(`[Provisioner] Profile "${name}" running as instance ${result.id}`);
                    this.relaunchAttempts.delete(name);
                    this.lastLaunchedAt.set(name, Date.now());
                    return true;
                }
                console.error(`[Provisioner] Unexpected launch result for profile "${name}": ${result.type}`);
                return false;
            } catch (error) {
                const code = error instanceof CodedError ? error.code : undefined;

                if (code === 'PROFILE_RUNNING') {
                    // An orphan reconnected between the kill and this launch.
                    console.error(`[Provisioner] Profile "${name}" is already running; leaving it alone`);
                    return true;
                }
                if (code === 'MAX_INSTANCES_REACHED') {
                    // Retrying cannot help - the cap is the answer.
                    console.error(`[Provisioner] Not starting profile "${name}": ${error instanceof Error ? error.message : String(error)}`);
                    return false;
                }

                console.error(`[Provisioner] Launch of profile "${name}" failed (attempt ${attempt}/${LAUNCH_ATTEMPTS}):`, error instanceof Error ? error.message : error);
                if (attempt < LAUNCH_ATTEMPTS) {
                    await delay(LAUNCH_RETRY_DELAY_MS * attempt);
                }
            }
        }

        return false;
    }

    private handleInstanceExit(event: InstanceExitEvent): void {
        if (this.shuttingDown || event.intentional) {
            return;
        }
        if (event.profileType !== 'managed' || !event.profile || !this.autostart.has(event.profile)) {
            return;
        }

        const profile = event.profile;
        if (this.relaunchTimers.has(profile)) {
            return;
        }

        // A browser that ran for a while and then died is a one-off; one that
        // dies seconds after every launch is crash-looping and must back off.
        const ranFor = Date.now() - (this.lastLaunchedAt.get(profile) ?? 0);
        const attempts = (ranFor >= STABLE_RUN_MS ? 0 : this.relaunchAttempts.get(profile) ?? 0) + 1;
        this.relaunchAttempts.set(profile, attempts);

        if (attempts > RELAUNCH_MAX_ATTEMPTS) {
            console.error(`[Provisioner] Profile "${profile}" exited ${attempts - 1} times without staying up; giving up. It will start again on the next task addressed to it.`);
            return;
        }

        const delayMs = Math.min(RELAUNCH_BASE_DELAY_MS * 2 ** (attempts - 1), RELAUNCH_MAX_DELAY_MS);
        console.error(`[Provisioner] Profile "${profile}" exited; relaunching in ${delayMs}ms (attempt ${attempts}/${RELAUNCH_MAX_ATTEMPTS})`);

        const timer = setTimeout(() => {
            this.relaunchTimers.delete(profile);
            if (this.shuttingDown) {
                return;
            }
            void this.launchProfile(profile).catch(error => {
                console.error(`[Provisioner] Relaunch of profile "${profile}" failed:`, error);
            });
        }, delayMs);
        timer.unref();
        this.relaunchTimers.set(profile, timer);
    }
}

/**
 * xdpyinfo is the check start-chromium.sh used and is present in the image; the
 * socket test is the fallback for hosts without x11-utils, where a missing
 * binary would otherwise look like a display that never comes up.
 */
async function isDisplayReady(display: string): Promise<boolean> {
    const viaXdpyinfo = await new Promise<boolean | null>((resolve) => {
        const child = spawn('xdpyinfo', ['-display', display], { stdio: 'ignore' });
        child.on('error', () => resolve(null));
        child.on('exit', (code) => resolve(code === 0));
    });

    if (viaXdpyinfo !== null) {
        return viaXdpyinfo;
    }

    const match = /^:(\d+)/.exec(display);
    return match ? existsSync(`/tmp/.X11-unix/X${match[1]}`) : false;
}

export const profileProvisioner = new ProfileProvisioner();
