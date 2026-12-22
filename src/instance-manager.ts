import type { WebSocket } from 'ws';
import type { BrowserBrand, BrowserInstance, RegistrationRequest, PendingCall, ToolCallMessage, ExtensionMessage } from './types.js';
import { config } from './types.js';
import { getConfig } from './config.js';
import { DEFAULT_PROFILE_NAME } from './profile-manager.js';

/**
 * The marker file is written by this server, but /register is reachable by
 * anything on loopback, so the reported name is treated as untrusted input:
 * anything that is not a plausible profile name is dropped rather than stored
 * and later used to route tasks.
 */
function normalizeProfileName(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(trimmed) ? trimmed : undefined;
}

/**
 * The extension's self-reported browser brand, also untrusted input. Kept only
 * when it is an object whose `name` is a non-empty string of at most 50
 * characters; `version` is kept when it is a non-empty string of at most 20
 * characters. Kept values are stored as sent; any other field is dropped.
 */
export function normalizeBrowserBrand(value: unknown): BrowserBrand | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return undefined;
    }
    const { name, version } = value as { name?: unknown; version?: unknown };
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 50) {
        return undefined;
    }
    const brand: BrowserBrand = { name };
    if (typeof version === 'string' && version.trim().length > 0 && version.length <= 20) {
        brand.version = version;
    }
    return brand;
}

/**
 * The name the person gave this browser profile in the extension's popup, also
 * untrusted input: 1 to 40 characters after trimming, with no control or
 * text-direction characters. Anything else counts as no name.
 */
export function normalizeProfileLabel(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > 40 || /[\p{Cc}\u2028-\u202E\u2066-\u2069]/u.test(trimmed)) {
        return undefined;
    }
    return trimmed;
}

class InstanceManager {
    private instances = new Map<string, BrowserInstance>();
    private portToInstance = new Map<number, string>();
    private pendingCalls = new Map<string, PendingCall>();
    private connectionCallbacks = new Map<string, {
        resolve: () => void;
        reject: (error: Error) => void;
    }>();
    private callIdCounter = 0;
    private disconnectCallbacks: Array<(instanceId: string) => void> = [];

    getNextAvailablePort(): number | null {
        // WS_PORT_START / WS_PORT_END (default 3301-3399, the same range the
        // old hard-coded constants gave). These were read into the config and
        // reported by /info but never used here, so a server on another PORT
        // still handed out 3301 and collided with a second server.
        const { wsPortStart, wsPortEnd } = getConfig();
        for (let port = wsPortStart; port <= wsPortEnd; port++) {
            if (!this.portToInstance.has(port)) {
                return port;
            }
        }
        return null;
    }

    register(request: RegistrationRequest): BrowserInstance | null {
        const port = this.getNextAvailablePort();
        if (port === null) {
            return null;
        }

        const instanceId = `inst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const instance: BrowserInstance = {
            id: instanceId,
            port,
            ws: null,
            userAgent: request.userAgent,
            windowId: request.windowId,
            connectedAt: Date.now(),
            lastActivity: Date.now(),
            lastPong: Date.now(),
            profileName: normalizeProfileName(request.profileName),
            browser: normalizeBrowserBrand(request.browser),
        };

        this.instances.set(instanceId, instance);
        this.portToInstance.set(port, instanceId);

        console.log(`[InstanceManager] Registered instance ${instanceId} on port ${port}${instance.profileName ? ` (profile ${instance.profileName})` : ''}${instance.browser ? ` [${instance.browser.name}]` : ''}`);
        return instance;
    }

    setWebSocket(instanceId: string, ws: WebSocket): boolean {
        const instance = this.instances.get(instanceId);
        if (!instance) {
            return false;
        }

        instance.ws = ws;
        instance.lastActivity = Date.now();
        console.log(`[InstanceManager] WebSocket connected for instance ${instanceId}`);

        // Trigger waiting callback if any
        const callback = this.connectionCallbacks.get(instanceId);
        if (callback) {
            callback.resolve();
        }

        return true;
    }

    waitForConnection(instanceId: string, timeout: number = 30000): Promise<void> {
        return new Promise((resolve, reject) => {
            const instance = this.instances.get(instanceId);

            // Already connected
            if (instance?.ws && instance.ws.readyState === 1) {
                resolve();
                return;
            }

            // Set up timeout
            const timer = setTimeout(() => {
                this.connectionCallbacks.delete(instanceId);
                reject(new Error(`Connection timeout for instance ${instanceId}`));
            }, timeout);

            // Store callback
            this.connectionCallbacks.set(instanceId, {
                resolve: () => {
                    clearTimeout(timer);
                    this.connectionCallbacks.delete(instanceId);
                    resolve();
                },
                reject: (error: Error) => {
                    clearTimeout(timer);
                    this.connectionCallbacks.delete(instanceId);
                    reject(error);
                },
            });
        });
    }

    unregister(instanceId: string): void {
        // Reject any waiting connection callback
        const callback = this.connectionCallbacks.get(instanceId);
        if (callback) {
            callback.reject(new Error('Instance unregistered'));
        }

        const instance = this.instances.get(instanceId);
        if (instance) {
            this.portToInstance.delete(instance.port);
            this.instances.delete(instanceId);
            console.log(`[InstanceManager] Unregistered instance ${instanceId}`);

            // Notify disconnect callbacks (e.g., task manager)
            for (const cb of this.disconnectCallbacks) {
                try {
                    cb(instanceId);
                } catch (error) {
                    console.error(`[InstanceManager] Disconnect callback error:`, error);
                }
            }
        }
    }

    /**
     * Register a callback to be called when an instance disconnects
     */
    onDisconnect(callback: (instanceId: string) => void): void {
        this.disconnectCallbacks.push(callback);
    }

    setProfileLabel(instanceId: string, value: unknown): void {
        const instance = this.instances.get(instanceId);
        if (instance) {
            instance.profileLabel = normalizeProfileLabel(value);
        }
    }

    updateLastPong(instanceId: string): void {
        const instance = this.instances.get(instanceId);
        if (instance) {
            instance.lastPong = Date.now();
        }
    }

    /**
     * Check if an instance has a live connection (WebSocket open and pong received recently).
     */
    private isAlive(instance: BrowserInstance): boolean {
        if (!instance.ws || instance.ws.readyState !== 1) {
            return false;
        }
        // Consider dead if no pong received in 45 seconds
        return (Date.now() - instance.lastPong) < 45000;
    }

    unregisterByPort(port: number): void {
        const instanceId = this.portToInstance.get(port);
        if (instanceId) {
            this.unregister(instanceId);
        }
    }

    getInstance(instanceId: string): BrowserInstance | undefined {
        return this.instances.get(instanceId);
    }

    getInstanceByPort(port: number): BrowserInstance | undefined {
        const instanceId = this.portToInstance.get(port);
        return instanceId ? this.instances.get(instanceId) : undefined;
    }

    /**
     * The instance untargeted callers get: anything that omits both instanceId
     * and profile (the REST tools, task submission, the MCP fallback).
     *
     * Prefers the `default` profile rather than simply taking the first alive
     * entry. Insertion order is registration order, and a browser that
     * re-registers - MV3 suspends the extension's service worker routinely -
     * moves to the back of the map permanently. With more than one profile
     * running that would silently hand untargeted traffic to another profile,
     * which is a different logged-in account: wrong-account results, no error.
     */
    getFirstConnectedInstance(): BrowserInstance | undefined {
        let fallback: BrowserInstance | undefined;

        for (const instance of this.instances.values()) {
            if (!this.isAlive(instance)) {
                continue;
            }
            if (instance.profileName === DEFAULT_PROFILE_NAME) {
                return instance;
            }
            fallback ??= instance;
        }

        // No identified default: either a single unmanaged browser (the
        // pre-migration shape) or identity not yet reported. First alive is
        // then the only sensible answer and matches historical behaviour.
        return fallback;
    }

    getAllInstances(): BrowserInstance[] {
        return Array.from(this.instances.values());
    }

    getConnectedInstances(): BrowserInstance[] {
        return Array.from(this.instances.values()).filter(
            inst => this.isAlive(inst)
        );
    }

    /**
     * Connected instances with one per browser profile, for showing to people
     * and AI apps. Extensions up to 2.1.2 can open a second connection from the
     * same profile. A window belongs to one profile, so two connections from
     * the same window are the same profile; the newest is the one the extension
     * uses. The spare stays open (and callable by id): closing it would make
     * the extension reconnect, again and again.
     */
    getConnectedBrowsers(): BrowserInstance[] {
        const newest = new Map<string, BrowserInstance>();
        for (const inst of this.getConnectedInstances()) {
            // 0 or nothing: the extension couldn't tell which window it is in.
            const key = inst.windowId
                ? JSON.stringify([inst.windowId, inst.browser?.name, inst.userAgent])
                : inst.id;
            // Registration order, so a later one replaces an earlier one.
            newest.set(key, inst);
        }
        return [...newest.values()];
    }

    /**
     * Connected instances that reported this managed profile at registration.
     * Survives the re-registration churn that makes launcher-side bookkeeping
     * go stale (every service-worker restart mints a new instanceId), so this
     * is what identifies a profile's browser after an MCP server restart.
     */
    getInstancesByProfile(profileName: string): BrowserInstance[] {
        return this.getConnectedInstances().filter(inst => inst.profileName === profileName);
    }

    async callTool(
        instanceId: string | undefined,
        toolName: string,
        args: Record<string, unknown>
    ): Promise<unknown> {
        let instance: BrowserInstance | undefined;

        if (instanceId) {
            instance = this.instances.get(instanceId);
            if (!instance) {
                throw new Error(`Instance not found: ${instanceId}`);
            }
        } else {
            instance = this.getFirstConnectedInstance();
            if (!instance) {
                throw new Error('No connected browser instances');
            }
        }

        if (!instance.ws || instance.ws.readyState !== 1) {
            throw new Error(`Instance ${instance.id} is not connected`);
        }

        const callId = `call_${++this.callIdCounter}`;
        const message: ToolCallMessage = {
            type: 'tool_call',
            id: callId,
            name: toolName,
            args,
        };

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pendingCalls.delete(callId);
                reject(new Error(`Tool call timeout: ${toolName}`));
            }, config.callTimeout);

            this.pendingCalls.set(callId, { resolve, reject, timeout });
            instance!.ws!.send(JSON.stringify(message));
            instance!.lastActivity = Date.now();
        });
    }

    handleMessage(instanceId: string, message: ExtensionMessage): void {
        const instance = this.instances.get(instanceId);
        if (instance) {
            instance.lastActivity = Date.now();
        }

        if (message.type === 'tool_result' || message.type === 'tool_error') {
            const pending = this.pendingCalls.get(message.id);
            if (pending) {
                clearTimeout(pending.timeout);
                this.pendingCalls.delete(message.id);

                if (message.type === 'tool_result') {
                    pending.resolve(message.result);
                } else {
                    pending.reject(new Error(message.error.message));
                }
            }
        }
    }
}

export const instanceManager = new InstanceManager();
