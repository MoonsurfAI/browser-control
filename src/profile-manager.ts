/**
 * Managed Profile Manager
 *
 * A managed profile is a named, persistent Chromium user-data-dir plus its
 * metadata, stored under ~/.moonsurf/profiles/<name>/.
 *
 * This exists because the launcher used to pass ~/.moonsurf itself as
 * --user-data-dir: every chromium launch sprayed Chromium's ~37 profile
 * directories next to extension/ and staged-extensions/, and a second
 * launcher-spawned browser hit the SingletonLock left by the first and died
 * with "Browser process exited before extension connected". One directory per
 * named profile fixes both.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { getSystemDownloadDir } from './download-watcher.js';
import { CodedError } from './types.js';
import { allowUnpackedExtensionPath } from './local-guard.js';
import type { ManagedProfile } from './types.js';

/** Path-safe, and doubles as the per-profile downloads subdirectory name. */
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const DEFAULT_PROFILE_NAME = 'default';

/**
 * Files Chromium uses to enforce one process per user-data-dir. They survive a
 * SIGKILL or a container stop, so a launch has to clear them - but only after
 * proving no live process still holds the lock.
 */
const SINGLETON_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];

const METADATA_FILE = 'profile.json';

/**
 * Identity marker packaged inside the profile's own copy of the extension.
 * An MV3 extension cannot learn its user-data-dir or profile name from any
 * API, but it can fetch a file bundled with itself - so a per-profile staged
 * copy is the only channel that survives service-worker restarts, which mint a
 * fresh instanceId and orphan all launcher-side bookkeeping.
 */
const PROFILE_MARKER_FILE = 'moonsurf-profile.json';

/**
 * Chromium has no --download-directory switch: the path is a profile
 * preference, so it can only be set by writing into the profile's own
 * Preferences file before the browser starts.
 */
const PREFERENCES_FILE = join('Default', 'Preferences');

interface ProfileMetadata {
    name: string;
    createdAt: number;
    autostart: boolean;
}

class ProfileManager {
    getMoonsurfDir(): string {
        return join(homedir(), '.moonsurf');
    }

    getProfilesRoot(): string {
        return join(this.getMoonsurfDir(), 'profiles');
    }

    getProfileDir(name: string): string {
        this.validateName(name);
        return join(this.getProfilesRoot(), name);
    }

    getUserDataDir(name: string): string {
        return join(this.getProfileDir(name), 'user-data');
    }

    /** Per-profile copy of the Moonsurf extension, carrying the identity marker. */
    getStagedExtensionDir(name: string): string {
        return join(this.getProfileDir(name), 'extension');
    }

    /** Legacy single-profile directory adopted as `default` by migrateLegacy(). */
    getLegacyUserDataDir(): string {
        return join(this.getMoonsurfDir(), 'chromium-profile');
    }

    /**
     * Where this profile's browser writes downloads.
     *
     * `default` deliberately stays on the shared ~/Downloads root: the n8n
     * workflow lists that directory and matches files by name, and moving it
     * would break the consumer before it has been migrated. Every other profile
     * gets its own subdirectory, which is what makes per-instance download
     * attribution correct - today every instance's watcher runs on the one
     * shared directory, so each of them reports every other browser's files.
     */
    getDownloadDir(name: string): string {
        this.validateName(name);
        const root = getSystemDownloadDir();
        return name === DEFAULT_PROFILE_NAME ? root : join(root, name);
    }

    validateName(name: string): void {
        if (!PROFILE_NAME_PATTERN.test(name)) {
            throw new CodedError(
                'INVALID_PROFILE_NAME',
                `Invalid profile name "${name}". Use 1-32 characters matching ${PROFILE_NAME_PATTERN.source}.`
            );
        }
    }

    exists(name: string): boolean {
        return existsSync(this.getProfileDir(name));
    }

    getProfile(name: string): ManagedProfile | null {
        if (!this.exists(name)) {
            return null;
        }
        return this.readMetadata(name);
    }

    listManagedProfiles(): ManagedProfile[] {
        const root = this.getProfilesRoot();
        if (!existsSync(root)) {
            return [];
        }

        const profiles: ManagedProfile[] = [];
        for (const entry of readdirSync(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !PROFILE_NAME_PATTERN.test(entry.name)) {
                continue;
            }
            profiles.push(this.readMetadata(entry.name));
        }

        return profiles.sort((a, b) => a.name.localeCompare(b.name));
    }

    createProfile(name: string, options: { autostart?: boolean } = {}): ManagedProfile {
        this.validateName(name);
        if (this.exists(name)) {
            throw new CodedError('PROFILE_EXISTS', `Profile "${name}" already exists.`);
        }

        mkdirSync(this.getUserDataDir(name), { recursive: true });

        const metadata: ProfileMetadata = {
            name,
            createdAt: Date.now(),
            autostart: options.autostart ?? false,
        };
        this.writeMetadata(name, metadata);
        this.applyDownloadPreferences(name);

        console.error(`[ProfileManager] Created profile "${name}" at ${this.getProfileDir(name)}`);
        return metadata;
    }

    /** Create the profile if it does not exist; returns it either way. */
    ensureProfile(name: string, options: { autostart?: boolean } = {}): ManagedProfile {
        const existing = this.getProfile(name);
        return existing ?? this.createProfile(name, options);
    }

    deleteProfile(name: string): void {
        this.validateName(name);
        if (!this.exists(name)) {
            throw new CodedError('PROFILE_NOT_FOUND', `Profile "${name}" does not exist.`);
        }
        if (name === DEFAULT_PROFILE_NAME) {
            // The default profile holds the manually established SellerSprite
            // session. Nothing reseeds it - recovery is a human at the VNC
            // viewer - so it is not deletable through the API.
            throw new CodedError('PROFILE_PROTECTED', `Profile "${name}" cannot be deleted through the API.`);
        }

        const holder = this.getLiveLockPid(name);
        if (holder !== null) {
            throw new CodedError(
                'PROFILE_RUNNING',
                `Profile "${name}" is in use by a running browser (pid ${holder}). Close it first.`
            );
        }

        rmSync(this.getProfileDir(name), { recursive: true, force: true });
        console.error(`[ProfileManager] Deleted profile "${name}"`);
    }

    /**
     * Make a profile directory launchable and return its --user-data-dir.
     * Throws PROFILE_RUNNING rather than clearing a lock a live browser holds:
     * two Chromium processes on one user-data-dir corrupts it.
     */
    prepareForLaunch(name: string): string {
        this.validateName(name);
        const userDataDir = this.getUserDataDir(name);
        mkdirSync(userDataDir, { recursive: true });

        const holder = this.getLiveLockPid(name);
        if (holder !== null) {
            throw new CodedError(
                'PROFILE_RUNNING',
                `Profile "${name}" is already in use by a running browser (pid ${holder}).`
            );
        }

        this.clearSingletonFiles(userDataDir);
        // Re-applied on every launch, not just at creation: Chromium rewrites
        // Preferences wholesale when it exits, and a profile whose download
        // path silently reverted would put its files in another profile's
        // directory rather than fail.
        this.applyDownloadPreferences(name);

        if (name === DEFAULT_PROFILE_NAME && existsSync(this.getLegacyUserDataDir())) {
            // Tells whoever debugs "why is default logged out" that the 288 MB
            // logged-in profile is still sitting at the old path, unmigrated.
            console.error(`[ProfileManager] ${this.getLegacyUserDataDir()} still exists and has not been migrated; "${DEFAULT_PROFILE_NAME}" will launch as a fresh profile`);
        }

        return userDataDir;
    }

    /**
     * Refresh this profile's copy of the extension and stamp it with the
     * profile name, returning the path to pass to --load-extension.
     *
     * Copied fresh on every launch so a server upgrade cannot leave a profile
     * running a stale extension build. Unpacked-extension IDs are derived from
     * the load path, so each profile's copy gets its own extension ID - which
     * is harmless: chrome.storage is per-profile regardless, and the local
     * guard is told about each copy's ID below.
     */
    stageExtension(name: string, sourceExtensionDir: string): string {
        this.validateName(name);
        if (!existsSync(join(sourceExtensionDir, 'manifest.json'))) {
            throw new Error(`No extension to stage at ${sourceExtensionDir}`);
        }

        const staged = this.getStagedExtensionDir(name);
        rmSync(staged, { recursive: true, force: true });
        mkdirSync(this.getProfileDir(name), { recursive: true });
        cpSync(sourceExtensionDir, staged, { recursive: true });
        writeFileSync(join(staged, PROFILE_MARKER_FILE), JSON.stringify({ profileName: name }, null, 2));

        // This copy's extension id is new (it is derived from the path), and
        // its registration will carry it as the Origin.
        allowUnpackedExtensionPath(staged);

        return staged;
    }

    /**
     * One-time adoption of the pre-managed-profiles directory as `default`.
     * A rename inside the same volume, so it is instant regardless of size.
     * Called once at startup by the provisioner, which first kills anything
     * still running against the legacy path: renaming a user-data-dir out from
     * under a live browser leaves it writing to an unreachable inode.
     */
    migrateLegacy(): boolean {
        const legacy = this.getLegacyUserDataDir();
        if (!existsSync(legacy)) {
            return false;
        }

        const legacyHolder = this.livePidForUserDataDir(legacy);
        if (legacyHolder !== null) {
            console.error(`[ProfileManager] Legacy profile at ${legacy} not migrated: still in use by pid ${legacyHolder}`);
            return false;
        }

        const target = this.getUserDataDir(DEFAULT_PROFILE_NAME);
        if (existsSync(target) && !this.isUnusedUserDataDir(target)) {
            console.error(`[ProfileManager] Legacy profile at ${legacy} not migrated: ${target} is already in use`);
            return false;
        }

        mkdirSync(this.getProfileDir(DEFAULT_PROFILE_NAME), { recursive: true });
        if (existsSync(target)) {
            rmSync(target, { recursive: true, force: true });
        }
        renameSync(legacy, target);

        const existing = existsSync(this.getMetadataPath(DEFAULT_PROFILE_NAME))
            ? this.readMetadata(DEFAULT_PROFILE_NAME)
            : null;
        this.writeMetadata(DEFAULT_PROFILE_NAME, {
            name: DEFAULT_PROFILE_NAME,
            createdAt: existing?.createdAt ?? Date.now(),
            autostart: true,
        });

        console.error(`[ProfileManager] Migrated ${legacy} -> ${target}`);
        return true;
    }

    /**
     * Point the profile's Chromium at its own download directory.
     *
     * Merged into <user-data>/Default/Preferences rather than written over it:
     * Chromium rewrites that file on exit with the profile's entire state, so
     * a blind overwrite between runs would discard everything the browser
     * learned - including, for the profiles this matters to, the session that
     * had to be established by hand.
     *
     * Only ever called while the browser is stopped (prepareForLaunch has
     * already proven no live process holds the lock), and every failure is
     * non-fatal: the profile then falls back to Chromium's own default
     * directory, which is exactly the pre-Phase-5 behaviour.
     */
    applyDownloadPreferences(name: string): void {
        const downloadDir = this.getDownloadDir(name);

        try {
            mkdirSync(downloadDir, { recursive: true });
        } catch (error) {
            console.error(`[ProfileManager] Could not create download directory ${downloadDir} for profile "${name}":`, error);
            return;
        }

        if (downloadDir === getSystemDownloadDir()) {
            // `default` keeps the shared root, which is Chromium's own default.
            // Writing the same path in would only add a way for the merge to
            // corrupt a 288 MB profile for no behavioural gain.
            return;
        }

        const prefsPath = join(this.getUserDataDir(name), PREFERENCES_FILE);
        try {
            const prefs: Record<string, unknown> = existsSync(prefsPath)
                ? JSON.parse(readFileSync(prefsPath, 'utf-8')) as Record<string, unknown>
                : {};

            const download = this.asObject(prefs.download);
            const savefile = this.asObject(prefs.savefile);
            if (download.default_directory === downloadDir
                && download.prompt_for_download === false
                && savefile.default_directory === downloadDir) {
                return;
            }

            download.default_directory = downloadDir;
            download.prompt_for_download = false;
            savefile.default_directory = downloadDir;
            prefs.download = download;
            prefs.savefile = savefile;

            mkdirSync(dirname(prefsPath), { recursive: true });
            writeFileSync(prefsPath, JSON.stringify(prefs));
            console.error(`[ProfileManager] Profile "${name}" downloads to ${downloadDir}`);
        } catch (error) {
            console.error(`[ProfileManager] Could not set download directory for profile "${name}" (falling back to Chromium's default):`, error);
        }
    }

    /**
     * Drop the lock files for a user-data-dir. Only safe once the caller has
     * established that no process is using the directory - two Chromium
     * processes on one user-data-dir corrupts it.
     */
    clearSingletonFiles(userDataDir: string): void {
        for (const file of SINGLETON_FILES) {
            rmSync(join(userDataDir, file), { force: true });
        }
    }

    /**
     * PID of the process holding the profile's SingletonLock, or null when the
     * lock is absent or stale. Catches browsers this server did not spawn -
     * orphans left by a moonsurf-mcp restart, or the container's own Chromium.
     */
    getLiveLockPid(name: string): number | null {
        return this.livePidForUserDataDir(this.getUserDataDir(name));
    }

    private livePidForUserDataDir(userDataDir: string): number | null {
        const lockPath = join(userDataDir, 'SingletonLock');
        let target: string;
        try {
            // Chromium writes SingletonLock as a dangling symlink whose target
            // is "<hostname>-<pid>"; there is no regular file to read.
            target = readlinkSync(lockPath);
        } catch {
            return null;
        }

        const pid = parseInt(target.slice(target.lastIndexOf('-') + 1), 10);
        if (!Number.isInteger(pid) || pid <= 0) {
            return null;
        }

        try {
            process.kill(pid, 0);
            return pid;
        } catch (error) {
            // EPERM means the process exists but belongs to another user.
            return (error as NodeJS.ErrnoException).code === 'EPERM' ? pid : null;
        }
    }

    private getMetadataPath(name: string): string {
        return join(this.getProfileDir(name), METADATA_FILE);
    }

    /** Tolerates a hand-made or corrupt profile directory by synthesizing defaults. */
    private readMetadata(name: string): ProfileMetadata {
        const path = this.getMetadataPath(name);
        let createdAt = Date.now();
        try {
            createdAt = statSync(this.getProfileDir(name)).birthtimeMs || createdAt;
        } catch {
            // fall through to now
        }

        try {
            const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<ProfileMetadata>;
            return {
                name,
                createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : createdAt,
                autostart: parsed.autostart === true,
            };
        } catch {
            return { name, createdAt, autostart: false };
        }
    }

    private writeMetadata(name: string, metadata: ProfileMetadata): void {
        writeFileSync(this.getMetadataPath(name), JSON.stringify(metadata, null, 2));
    }

    /** Copy of a Preferences sub-object, or an empty one when the key is absent or malformed. */
    private asObject(value: unknown): Record<string, unknown> {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return {};
        }
        return { ...(value as Record<string, unknown>) };
    }

    /**
     * True when a user-data-dir exists but no Chromium has ever started in it,
     * so overwriting it loses nothing.
     */
    private isUnusedUserDataDir(dir: string): boolean {
        try {
            return readdirSync(dir).length === 0;
        } catch {
            return false;
        }
    }
}

export const profileManager = new ProfileManager();
