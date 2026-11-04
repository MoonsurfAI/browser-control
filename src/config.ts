/**
 * Server Configuration
 *
 * Supports both environment variables and programmatic configuration.
 * Environment variables take precedence for deployment flexibility.
 */

export interface ServerConfig {
    // True when REMOTE_MODE=true (Docker image, droplets). Turns the local
    // guard off; see local-guard.ts.
    remoteMode: boolean;

    // Server binding
    host: string;
    port: number;
    publicUrl?: string;  // Public URL for client-facing endpoints (remote deployments)

    // WebSocket configuration
    wsHost: string;
    wsPortStart: number;
    wsPortEnd: number;

    // Security
    auth: {
        enabled: boolean;
        tokens: string[];
    };

    // Extra chrome-extension ids the local guard accepts as an Origin, on top
    // of the Web Store id and the unpacked copies this server loads itself.
    allowedExtensionIds: string[];

    // TLS/HTTPS
    tls: {
        enabled: boolean;
        cert?: string;
        key?: string;
    };

    // CORS
    cors: {
        enabled: boolean;
        origins: string[];
        credentials: boolean;
    };

    // Rate limiting
    rateLimit: {
        enabled: boolean;
        maxConnectionsPerIP: number;
        maxCallsPerMinute: number;
    };

    // Browser defaults
    browser: {
        headlessDefault: boolean;
        defaultMode: 'chrome' | 'testing' | 'chromium';
        maxInstances: number;
        // MOONSURF_BROWSER_LAUNCH (default on). Off in Moonsurf Desktop: the
        // server never starts or stops a browser (browser_instance new/close,
        // task auto-launch, autostart profiles); people connect their own Chrome.
        launchEnabled: boolean;
    };

    // Logging
    logging: {
        level: 'debug' | 'info' | 'warn' | 'error';
        auditEnabled: boolean;
    };

    // Task execution
    tasks: {
        enabled: boolean;
        wsHost: string;
        wsPort: number;
        publicUrl?: string;
        commandTimeout: number;
        maxQueueSize: number;
        autoLaunchProfile: boolean;
    };

    // AI self-healing for task execution
    selfHealing: {
        enabled: boolean;
        openRouterApiKey?: string;
        openRouterBaseUrl: string;
        openRouterModel: string;
        maxAttempts: number;
        maxRepairCommands: number;
        timeout: number;
        includeScreenshot: boolean;
    };
}

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
    if (value === undefined) return defaultValue;
    return value.toLowerCase() === 'true' || value === '1';
}

/** on/off switch: off, false, 0 and no turn it off; anything else (or unset) keeps the default. */
function parseOnOff(value: string | undefined, defaultValue: boolean): boolean {
    if (value === undefined || value.trim() === '') return defaultValue;
    const v = value.trim().toLowerCase();
    if (['off', 'false', '0', 'no'].includes(v)) return false;
    if (['on', 'true', '1', 'yes'].includes(v)) return true;
    return defaultValue;
}

function parseNumber(value: string | undefined, defaultValue: number): number {
    if (value === undefined) return defaultValue;
    const parsed = parseInt(value, 10);
    return isNaN(parsed) ? defaultValue : parsed;
}

function parseStringArray(value: string | undefined, defaultValue: string[]): string[] {
    if (value === undefined || value.trim() === '') return defaultValue;
    return value.split(',').map(s => s.trim()).filter(s => s.length > 0);
}

export function loadConfig(): ServerConfig {
    const isRemote = parseBoolean(process.env.REMOTE_MODE, false);

    return {
        remoteMode: isRemote,

        // Server binding - use 0.0.0.0 for remote mode to accept external connections
        host: process.env.HOST || (isRemote ? '0.0.0.0' : 'localhost'),
        port: parseNumber(process.env.PORT, 3300),
        publicUrl: process.env.PUBLIC_URL || undefined,

        // WebSocket configuration (always localhost - extension connects locally)
        wsHost: 'localhost',
        wsPortStart: parseNumber(process.env.WS_PORT_START, 3301),
        wsPortEnd: parseNumber(process.env.WS_PORT_END, 3399),

        // Security - enabled by default in remote mode
        auth: {
            enabled: parseBoolean(process.env.AUTH_ENABLED, isRemote),
            tokens: parseStringArray(process.env.AUTH_TOKENS, []),
        },

        allowedExtensionIds: parseStringArray(process.env.MOONSURF_ALLOWED_EXTENSION_IDS, [])
            .map(id => id.toLowerCase()),

        // TLS/HTTPS
        tls: {
            enabled: parseBoolean(process.env.TLS_ENABLED, false),
            cert: process.env.TLS_CERT_PATH,
            key: process.env.TLS_KEY_PATH,
        },

        // CORS - more permissive in remote mode
        cors: {
            enabled: parseBoolean(process.env.CORS_ENABLED, isRemote),
            origins: parseStringArray(process.env.CORS_ORIGINS, isRemote ? [] : ['*']),
            credentials: parseBoolean(process.env.CORS_CREDENTIALS, true),
        },

        // Rate limiting - enabled by default in remote mode
        rateLimit: {
            enabled: parseBoolean(process.env.RATE_LIMIT_ENABLED, isRemote),
            maxConnectionsPerIP: parseNumber(process.env.RATE_LIMIT_MAX_CONNECTIONS, 10),
            maxCallsPerMinute: parseNumber(process.env.RATE_LIMIT_MAX_CALLS, 100),
        },

        // Browser defaults
        browser: {
            headlessDefault: parseBoolean(process.env.HEADLESS_DEFAULT, isRemote),
            defaultMode: (process.env.BROWSER_DEFAULT_MODE as 'chrome' | 'testing' | 'chromium') || 'chromium',
            // Ceiling on concurrently running browsers, counted across every
            // instance the server knows about. Measured ~1.2 GB RSS each
            // against the container's MEM_LIMIT=6G / CPU_LIMIT=3. Clamped to at
            // least 1 so a typo'd MAX_BROWSER_INSTANCES=0 cannot make every
            // launch fail with MAX_INSTANCES_REACHED.
            maxInstances: Math.max(1, parseNumber(process.env.MAX_BROWSER_INSTANCES, 3)),
            launchEnabled: parseOnOff(process.env.MOONSURF_BROWSER_LAUNCH, true),
        },

        // Logging
        logging: {
            level: (process.env.LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error') || 'info',
            auditEnabled: parseBoolean(process.env.AUDIT_LOG_ENABLED, isRemote),
        },

        // Task execution
        tasks: {
            enabled: parseBoolean(process.env.TASKS_ENABLED, true),
            // Client-facing, unlike the extension sockets (which are pinned to
            // localhost by wsHost). Defaults to localhost so an existing
            // deployment does not start accepting remote task submissions on
            // upgrade; set TASKS_WS_HOST=0.0.0.0 to expose it, which is only
            // safe with AUTH_ENABLED=true since the task socket is a full
            // browser-control channel.
            wsHost: process.env.TASKS_WS_HOST || 'localhost',
            wsPort: parseNumber(process.env.TASKS_WS_PORT, 3400),
            // The address clients should dial for task updates. Needed when the
            // task socket is reached on its own hostname rather than the API host
            // plus a port, which is the usual shape behind a tunnel or proxy.
            publicUrl: process.env.TASKS_PUBLIC_URL || undefined,
            commandTimeout: parseNumber(process.env.TASKS_COMMAND_TIMEOUT, 60000),
            maxQueueSize: parseNumber(process.env.TASKS_MAX_QUEUE_SIZE, 100),
            // A task addressed to a profile with no running browser starts one
            // instead of failing. Without this a container restart silently
            // breaks every scheduled submission until someone calls
            // browser_instance new; the cost is that such a submission blocks
            // ~10-20s while Chromium boots.
            autoLaunchProfile: parseBoolean(process.env.TASKS_AUTO_LAUNCH_PROFILE, true),
        },

        // AI self-healing
        selfHealing: {
            enabled: parseBoolean(process.env.SELF_HEALING_ENABLED, true),
            openRouterApiKey: process.env.OPENROUTER_API_KEY,
            openRouterBaseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
            openRouterModel: process.env.OPENROUTER_MODEL || 'openai/gpt-5.5',
            maxAttempts: parseNumber(process.env.SELF_HEALING_MAX_ATTEMPTS, 3),
            maxRepairCommands: parseNumber(process.env.SELF_HEALING_MAX_REPAIR_COMMANDS, 8),
            timeout: parseNumber(process.env.SELF_HEALING_TIMEOUT, 45000),
            includeScreenshot: parseBoolean(process.env.SELF_HEALING_INCLUDE_SCREENSHOT, true),
        },
    };
}

// Singleton config instance
let configInstance: ServerConfig | null = null;

export function getConfig(): ServerConfig {
    if (!configInstance) {
        configInstance = loadConfig();
    }
    return configInstance;
}

export function resetConfig(): void {
    configInstance = null;
}

/**
 * Validates configuration and returns warnings/errors
 */
export function validateConfig(config: ServerConfig): { valid: boolean; warnings: string[]; errors: string[] } {
    const warnings: string[] = [];
    const errors: string[] = [];

    // Check TLS configuration
    if (config.tls.enabled) {
        if (!config.tls.cert || !config.tls.key) {
            errors.push('TLS enabled but cert/key paths not provided (TLS_CERT_PATH, TLS_KEY_PATH)');
        }
    }

    // Warn about security in remote mode
    if (config.host === '0.0.0.0' || config.wsHost === '0.0.0.0') {
        if (!config.auth.enabled) {
            warnings.push('Server accepting external connections but authentication is disabled');
        }
        if (!config.tls.enabled) {
            warnings.push('Server accepting external connections over unencrypted HTTP/WS');
        }
        if (config.auth.enabled && config.auth.tokens.length === 0) {
            errors.push('Authentication enabled but no tokens configured (AUTH_TOKENS)');
        }
    }

    // Warn about empty CORS origins in remote mode
    if (config.cors.enabled && config.cors.origins.length === 0) {
        warnings.push('CORS enabled but no origins specified - all origins will be allowed');
    }

    if (config.selfHealing.enabled && !config.selfHealing.openRouterApiKey) {
        warnings.push('AI self-healing enabled but OPENROUTER_API_KEY is not configured; healing will be skipped on failures');
    }

    return {
        valid: errors.length === 0,
        warnings,
        errors,
    };
}

/**
 * Prints configuration summary to console
 */
export function printConfigSummary(config: ServerConfig): void {
    const isRemote = config.host === '0.0.0.0' || config.wsHost === '0.0.0.0';

    console.error('[Config] Server Configuration:');
    console.error(`[Config]   Mode: ${isRemote ? 'REMOTE' : 'LOCAL'}`);
    console.error(`[Config]   HTTP: ${config.tls.enabled ? 'https' : 'http'}://${config.host}:${config.port}`);
    if (config.publicUrl) {
        console.error(`[Config]   Public URL: ${config.publicUrl}`);
    }
    console.error(`[Config]   WebSocket: ${config.tls.enabled ? 'wss' : 'ws'}://${config.wsHost}:${config.wsPortStart}-${config.wsPortEnd}`);
    console.error(`[Config]   Auth: ${config.auth.enabled ? 'ENABLED' : 'disabled'} (tokens: ${config.auth.tokens.length})`);
    console.error(`[Config]   TLS: ${config.tls.enabled ? 'ENABLED' : 'disabled'}`);
    console.error(`[Config]   CORS: ${config.cors.enabled ? 'ENABLED' : 'disabled'}`);
    console.error(`[Config]   Rate Limit: ${config.rateLimit.enabled ? 'ENABLED' : 'disabled'} (max: ${config.rateLimit.maxCallsPerMinute}/min)`);
    console.error(`[Config]   Headless Default: ${config.browser.headlessDefault}`);
    console.error(`[Config]   Max Browser Instances: ${config.browser.maxInstances}`);
    console.error(`[Config]   Browser Launch: ${config.browser.launchEnabled ? 'on' : 'off (MOONSURF_BROWSER_LAUNCH=off: own Chrome only)'}`);
    console.error(`[Config]   Tasks: ${config.tasks.enabled ? 'ENABLED' : 'disabled'} (port: ${config.tasks.wsPort}, timeout: ${config.tasks.commandTimeout}ms, auto-launch profile: ${config.tasks.autoLaunchProfile})`);
    console.error(`[Config]   Self-Healing: ${config.selfHealing.enabled ? 'ENABLED' : 'disabled'} (model: ${config.selfHealing.openRouterModel}, attempts: ${config.selfHealing.maxAttempts})`);

    const validation = validateConfig(config);
    if (validation.warnings.length > 0) {
        validation.warnings.forEach(w => console.error(`[Config] ⚠️  WARNING: ${w}`));
    }
    if (validation.errors.length > 0) {
        validation.errors.forEach(e => console.error(`[Config] ❌ ERROR: ${e}`));
    }
}
