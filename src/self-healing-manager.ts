import OpenAI from 'openai';
import { getConfig } from './config.js';
import { handleMCPRequest } from './mcp-handler.js';
import { toolDefinitions } from './tool-definitions.js';
import type {
    HealingEvent,
    Task,
    TaskCommand,
    TaskCommandInput,
} from './types.js';

interface MCPRequest {
    jsonrpc: '2.0';
    id: string | number;
    method: string;
    params?: Record<string, unknown>;
}

interface MCPContentItem {
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
}

interface MCPResponse {
    jsonrpc: '2.0';
    id: string | number;
    result?: {
        content?: MCPContentItem[];
        isError?: boolean;
    };
    error?: { code: number; message: string };
}

export interface PageContext {
    url?: string;
    origin?: string;
    hostname?: string;
    title?: string;
}

interface BrowserContext extends PageContext {
    viewportDom?: unknown;
    viewportElements?: number;
    screenshot?: {
        data: string;
        mimeType: string;
    };
    collectionErrors: string[];
}

interface RepairResponse {
    decision: 'retry_rewritten_task' | 'give_up';
    reason: string;
    rewritten_commands: TaskCommandInput[];
    resume_from_index: number;
    risk_notes: string[];
    expected_fix: string;
}

export interface HealingPlanResult {
    recovered: boolean;
    skipped?: boolean;
    attemptId?: string;
    commands?: TaskCommandInput[];
    reason?: string;
}

export interface HealingAttemptInput {
    task: Task;
    command: TaskCommand;
    commandIndex: number;
    attempt: number;
    emitEvent: (event: HealingEvent) => void;
}

const DESTRUCTIVE_PATTERN = /\b(delete|remove account|close account|purchase|checkout|buy now|submit payment|pay\b|transfer money|wire|refund|cancel subscription|place order)\b/i;

class SelfHealingManager {
    async planRepair(input: HealingAttemptInput): Promise<HealingPlanResult> {
        const config = getConfig();
        const attemptId = `heal_${input.task.id}_${input.commandIndex}_${input.attempt}`;

        const emit = (event: Omit<HealingEvent, 'id' | 'taskId' | 'commandId' | 'commandIndex' | 'attempt' | 'timestamp'>) => {
            input.emitEvent({
                id: attemptId,
                taskId: input.task.id,
                commandId: input.command.id,
                commandIndex: input.commandIndex,
                attempt: input.attempt,
                timestamp: Date.now(),
                ...event,
            });
        };

        emit({
            status: 'started',
            model: config.selfHealing.openRouterModel,
            reason: `Command failed: ${input.command.error?.message || 'unknown error'}`,
        });

        if (!config.selfHealing.enabled || input.task.selfHealing?.enabled === false) {
            emit({
                status: 'skipped',
                outcome: 'skipped',
                reason: 'AI self-healing is disabled for this task',
            });
            return { recovered: false, skipped: true, attemptId };
        }

        if (!config.selfHealing.openRouterApiKey) {
            emit({
                status: 'skipped',
                outcome: 'skipped',
                reason: 'OPENROUTER_API_KEY is not configured',
            });
            return { recovered: false, skipped: true, attemptId };
        }

        try {
            const browserContext = await this.collectBrowserContext(input.task.instanceId);
            emit({
                status: 'context_collected',
                context: {
                    url: browserContext.url,
                    origin: browserContext.origin,
                    title: browserContext.title,
                    viewportElements: browserContext.viewportElements,
                    screenshotIncluded: Boolean(browserContext.screenshot),
                },
                error: browserContext.collectionErrors.length > 0
                    ? { code: 'PARTIAL_CONTEXT', message: browserContext.collectionErrors.join('; ') }
                    : undefined,
            });

            emit({
                status: 'model_requested',
                model: config.selfHealing.openRouterModel,
            });

            const repair = await this.requestRepair(input, browserContext);
            emit({
                status: 'model_response',
                model: config.selfHealing.openRouterModel,
                reason: repair.reason,
                proposedCommands: Array.isArray(repair.rewritten_commands)
                    ? this.sanitizeCommands(repair.rewritten_commands)
                    : undefined,
            });

            const validation = this.validateRepair(input, repair, browserContext);
            if (!validation.valid) {
                emit({
                    status: 'validation_failed',
                    outcome: 'failed',
                    reason: repair.reason,
                    validationErrors: validation.errors,
                });
                return { recovered: false, attemptId, reason: validation.errors.join('; ') };
            }

            const acceptedCommands = repair.rewritten_commands.slice(input.commandIndex);
            emit({
                status: 'retry_started',
                acceptedCommands: this.sanitizeCommands(acceptedCommands),
                reason: repair.expected_fix || repair.reason,
            });

            return {
                recovered: true,
                attemptId,
                commands: repair.rewritten_commands,
                reason: repair.expected_fix || repair.reason,
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            emit({
                status: 'gave_up',
                outcome: 'failed',
                error: {
                    code: 'HEALING_ERROR',
                    message,
                },
            });
            return { recovered: false, attemptId, reason: message };
        }
    }

    createOutcomeEvent(input: HealingAttemptInput, attemptId: string, succeeded: boolean, reason?: string): HealingEvent {
        return {
            id: attemptId,
            taskId: input.task.id,
            commandId: input.command.id,
            commandIndex: input.commandIndex,
            attempt: input.attempt,
            timestamp: Date.now(),
            status: succeeded ? 'retry_succeeded' : 'retry_failed',
            outcome: succeeded ? 'success' : 'failed',
            reason,
        };
    }

    /**
     * Where the browser currently is. Shared with the task manager, which
     * attaches it to failed commands: a profile that lost its session fails on
     * whatever the site redirects to, and the URL is the only reliable signal
     * of that - detecting a login wall by its markup is site-specific and wrong
     * in both directions.
     */
    async collectPageContext(instanceId: string, timeout: number = 8000): Promise<PageContext> {
        const pageInfo = await this.callTool(instanceId, 'browser_execute', {
            expression: `(() => ({
                url: location.href,
                origin: location.origin,
                hostname: location.hostname,
                title: document.title
            }))()`,
        }, timeout);

        if (!this.isRecord(pageInfo) || !this.isRecord(pageInfo.value)) {
            return {};
        }

        return {
            url: typeof pageInfo.value.url === 'string' ? pageInfo.value.url : undefined,
            origin: typeof pageInfo.value.origin === 'string' ? pageInfo.value.origin : undefined,
            hostname: typeof pageInfo.value.hostname === 'string' ? pageInfo.value.hostname : undefined,
            title: typeof pageInfo.value.title === 'string' ? pageInfo.value.title : undefined,
        };
    }

    private async collectBrowserContext(instanceId: string): Promise<BrowserContext> {
        const config = getConfig();
        const context: BrowserContext = {
            collectionErrors: [],
        };

        try {
            Object.assign(context, await this.collectPageContext(instanceId));
        } catch (error) {
            context.collectionErrors.push(`page info: ${this.errorMessage(error)}`);
        }

        try {
            const viewportDom = await this.callTool(instanceId, 'browser_content', {
                action: 'get_viewport_dom',
                maxElements: 220,
                domDepth: 1,
                minSize: 1,
            }, 12000);
            context.viewportDom = viewportDom;
            if (this.isRecord(viewportDom) && typeof viewportDom.totalElements === 'number') {
                context.viewportElements = viewportDom.totalElements;
            }
        } catch (error) {
            context.collectionErrors.push(`viewport DOM: ${this.errorMessage(error)}`);
        }

        if (config.selfHealing.includeScreenshot) {
            try {
                const screenshot = await this.callTool(instanceId, 'browser_content', {
                    action: 'screenshot',
                    format: 'png',
                    fullPage: false,
                }, 12000);

                if (this.isRecord(screenshot) && typeof screenshot.data === 'string') {
                    context.screenshot = {
                        data: screenshot.data,
                        mimeType: typeof screenshot.mimeType === 'string' ? screenshot.mimeType : 'image/png',
                    };
                }
            } catch (error) {
                context.collectionErrors.push(`screenshot: ${this.errorMessage(error)}`);
            }
        }

        return context;
    }

    private async requestRepair(input: HealingAttemptInput, browserContext: BrowserContext): Promise<RepairResponse> {
        const config = getConfig();
        const client = new OpenAI({
            apiKey: config.selfHealing.openRouterApiKey,
            baseURL: config.selfHealing.openRouterBaseUrl,
            defaultHeaders: {
                'HTTP-Referer': 'https://moonsurf.ai',
                'X-Title': 'Moonsurf Browser Control',
            },
        });

        const userText = JSON.stringify({
            task: {
                name: input.task.name,
                intention: input.task.intention,
                failedCommandIndex: input.commandIndex,
                failedCommand: this.toCommandInput(input.command),
                failedError: input.command.error,
                commands: input.task.commands.map(command => this.toCommandInput(command)),
            },
            browser: {
                url: browserContext.url,
                origin: browserContext.origin,
                title: browserContext.title,
                viewportDom: browserContext.viewportDom,
                collectionErrors: browserContext.collectionErrors,
            },
            constraints: {
                output: 'Return only JSON matching the provided schema.',
                rewritePolicy: 'Return the full task command list. Preserve already-successful commands before failedCommandIndex exactly. Rewrite the failed command and any remaining commands as needed.',
                resumePolicy: `resume_from_index must be ${input.commandIndex}.`,
                maxCommandsFromFailedIndex: config.selfHealing.maxRepairCommands,
                safety: 'Stay on the same origin. Do not submit payments, place orders, delete data, close accounts, or perform destructive actions.',
            },
            availableTools: toolDefinitions,
        });

        const content: Array<Record<string, unknown>> = [{ type: 'text', text: userText }];
        if (browserContext.screenshot) {
            content.push({
                type: 'image_url',
                image_url: {
                    url: `data:${browserContext.screenshot.mimeType};base64,${browserContext.screenshot.data}`,
                },
            });
        }

        const completion = await this.withTimeout(
            client.chat.completions.create({
                model: config.selfHealing.openRouterModel,
                messages: [
                    {
                        role: 'system',
                        content: 'You repair browser automation task commands. You must return valid JSON only. Prefer minimal same-domain repairs using the provided Moonsurf tools.',
                    },
                    {
                        role: 'user',
                        content: content as never,
                    },
                ],
                response_format: {
                    type: 'json_schema',
                    json_schema: {
                        name: 'moonsurf_self_healing_repair',
                        strict: false,
                        schema: {
                            type: 'object',
                            properties: {
                                decision: { type: 'string', enum: ['retry_rewritten_task', 'give_up'] },
                                reason: { type: 'string' },
                                rewritten_commands: {
                                    type: 'array',
                                    items: {
                                        type: 'object',
                                        properties: {
                                            tool_name: { type: 'string' },
                                            intention: { type: 'string' },
                                            args: { type: 'object' },
                                        },
                                        required: ['tool_name', 'intention', 'args'],
                                    },
                                },
                                resume_from_index: { type: 'number' },
                                risk_notes: { type: 'array', items: { type: 'string' } },
                                expected_fix: { type: 'string' },
                            },
                            required: ['decision', 'reason', 'rewritten_commands', 'resume_from_index', 'risk_notes', 'expected_fix'],
                        },
                    },
                } as never,
            }),
            config.selfHealing.timeout
        );

        const responseContent = completion.choices[0]?.message?.content;
        const responseText = typeof responseContent === 'string'
            ? responseContent
            : JSON.stringify(responseContent);

        if (!responseText) {
            throw new Error('OpenRouter returned an empty repair response');
        }

        const parsed = JSON.parse(responseText) as RepairResponse;
        return parsed;
    }

    private validateRepair(
        input: HealingAttemptInput,
        repair: RepairResponse,
        browserContext: BrowserContext
    ): { valid: boolean; errors: string[] } {
        const config = getConfig();
        const errors: string[] = [];

        if (repair.decision !== 'retry_rewritten_task') {
            errors.push(`Model chose not to repair: ${repair.reason || 'no reason provided'}`);
        }

        if (!Array.isArray(repair.rewritten_commands)) {
            errors.push('rewritten_commands must be an array');
            return { valid: false, errors };
        }

        if (repair.resume_from_index !== input.commandIndex) {
            errors.push(`resume_from_index must be ${input.commandIndex}`);
        }

        if (repair.rewritten_commands.length < input.commandIndex + 1) {
            errors.push('rewritten_commands must include the failed command index');
        }

        const repairSuffixLength = repair.rewritten_commands.length - input.commandIndex;
        if (repairSuffixLength > config.selfHealing.maxRepairCommands) {
            errors.push(`repair suffix has ${repairSuffixLength} commands; max is ${config.selfHealing.maxRepairCommands}`);
        }

        for (let i = 0; i < input.commandIndex; i++) {
            const original = this.toCommandInput(input.task.commands[i]);
            const rewritten = repair.rewritten_commands[i];
            if (!this.deepEqual(original, rewritten)) {
                errors.push(`successful command at index ${i} must be preserved exactly`);
            }
        }

        const baseOrigin = browserContext.origin;
        const baseHostname = browserContext.hostname;
        for (let i = input.commandIndex; i < repair.rewritten_commands.length; i++) {
            const command = repair.rewritten_commands[i];
            errors.push(...this.validateCommandShape(command, i));
            errors.push(...this.validateSafety(command, i, baseOrigin, baseHostname, input.task.commands[i]));
        }

        return {
            valid: errors.length === 0,
            errors,
        };
    }

    private validateCommandShape(command: TaskCommandInput, index: number): string[] {
        const errors: string[] = [];

        if (!this.isRecord(command)) {
            return [`command ${index} must be an object`];
        }

        const definition = toolDefinitions.find(tool => tool.name === command.tool_name);
        if (!definition) {
            errors.push(`command ${index} uses unknown tool: ${command.tool_name}`);
            return errors;
        }

        if (typeof command.intention !== 'string' || command.intention.trim() === '') {
            errors.push(`command ${index} must include a non-empty intention`);
        }

        if (!this.isRecord(command.args)) {
            errors.push(`command ${index} args must be an object`);
            return errors;
        }

        const schema = definition.inputSchema;
        for (const requiredField of schema.required || []) {
            if (!(requiredField in command.args)) {
                errors.push(`command ${index} missing required arg: ${requiredField}`);
            }
        }

        for (const [fieldName, fieldSchema] of Object.entries(schema.properties || {})) {
            const value = command.args[fieldName];
            if (value === undefined || !this.isRecord(fieldSchema) || !Array.isArray(fieldSchema.enum)) {
                continue;
            }
            if (!fieldSchema.enum.includes(value)) {
                errors.push(`command ${index} arg ${fieldName} must be one of: ${fieldSchema.enum.join(', ')}`);
            }
        }

        return errors;
    }

    private validateSafety(
        command: TaskCommandInput,
        index: number,
        baseOrigin?: string,
        baseHostname?: string,
        originalCommand?: TaskCommand
    ): string[] {
        const errors: string[] = [];
        const serialized = JSON.stringify({ intention: command.intention, args: command.args });

        if (DESTRUCTIVE_PATTERN.test(serialized)) {
            errors.push(`command ${index} appears destructive and is not allowed during self-healing`);
        }

        if (command.tool_name === 'browser_instance') {
            errors.push(`command ${index} cannot manage browser instances during self-healing`);
        }

        if (command.tool_name === 'browser_interact' && command.args.action === 'upload') {
            const original = originalCommand ? this.toCommandInput(originalCommand) : undefined;
            if (!original || !this.deepEqual(original, command)) {
                errors.push(`command ${index} cannot introduce or change file uploads during self-healing`);
            }
        }

        const urls = this.extractUrls(command.args);
        for (const url of urls) {
            if (!this.isSameOrigin(url, baseOrigin)) {
                errors.push(`command ${index} URL is outside the current origin: ${url}`);
            }
        }

        if (command.tool_name === 'browser_network') {
            const domain = typeof command.args.domain === 'string' ? command.args.domain.replace(/^\./, '') : undefined;
            if (domain && baseHostname && domain !== baseHostname) {
                errors.push(`command ${index} network domain is outside the current host: ${domain}`);
            }
        }

        if (command.tool_name === 'browser_execute') {
            const expression = typeof command.args.expression === 'string' ? command.args.expression : '';
            if (/(location\s*=|location\.href|location\.assign|location\.replace|window\.open|fetch\s*\(|XMLHttpRequest|document\.cookie\s*=|localStorage\.setItem|sessionStorage\.setItem|\.submit\s*\(|\.click\s*\()/i.test(expression)) {
                errors.push(`command ${index} browser_execute expression performs navigation, mutation, or synthetic interaction that is not allowed during self-healing`);
            }
        }

        return errors;
    }

    private extractUrls(value: unknown): string[] {
        const urls: string[] = [];

        if (typeof value === 'string') {
            if (/^https?:\/\//i.test(value)) urls.push(value);
            return urls;
        }

        if (Array.isArray(value)) {
            for (const item of value) urls.push(...this.extractUrls(item));
            return urls;
        }

        if (this.isRecord(value)) {
            for (const [key, item] of Object.entries(value)) {
                if (key.toLowerCase().includes('url')) {
                    urls.push(...this.extractUrls(item));
                } else if (Array.isArray(item) || this.isRecord(item)) {
                    urls.push(...this.extractUrls(item));
                }
            }
        }

        return urls;
    }

    private isSameOrigin(url: string, baseOrigin?: string): boolean {
        if (!baseOrigin) return false;
        try {
            return new URL(url).origin === baseOrigin;
        } catch {
            return false;
        }
    }

    private async callTool(
        instanceId: string,
        name: string,
        args: Record<string, unknown>,
        timeout: number
    ): Promise<unknown> {
        const request: MCPRequest = {
            jsonrpc: '2.0',
            id: `self_healing_${Date.now()}_${Math.random().toString(36).slice(2)}`,
            method: 'tools/call',
            params: {
                name,
                arguments: {
                    ...args,
                    instanceId,
                },
            },
        };

        const response = await this.withTimeout(
            handleMCPRequest(request) as Promise<MCPResponse>,
            timeout
        );

        if (response.error) {
            throw new Error(response.error.message);
        }

        if (response.result?.isError) {
            throw new Error(this.extractErrorMessage(response.result.content) || 'Tool returned error');
        }

        const content = response.result?.content || [];
        if (content.length === 0) return null;

        const first = content[0];
        if (first.type === 'image') {
            return {
                data: first.data,
                mimeType: first.mimeType,
            };
        }

        if (first.type === 'text' && first.text) {
            try {
                return JSON.parse(first.text);
            } catch {
                return first.text;
            }
        }

        return first;
    }

    private extractErrorMessage(content?: MCPContentItem[]): string | undefined {
        if (!Array.isArray(content) || !content[0]?.text) return undefined;
        try {
            const parsed = JSON.parse(content[0].text);
            if (this.isRecord(parsed.error) && typeof parsed.error.message === 'string') {
                return parsed.error.message;
            }
        } catch {
            return content[0].text;
        }
        return content[0].text;
    }

    private toCommandInput(command: TaskCommand): TaskCommandInput {
        return {
            tool_name: command.tool_name,
            intention: command.intention,
            args: command.args,
        };
    }

    private sanitizeCommands(commands: TaskCommandInput[]): TaskCommandInput[] {
        return commands.map(command => ({
            tool_name: command.tool_name,
            intention: command.intention,
            args: this.redactSensitiveValues(command.args) as Record<string, unknown>,
        }));
    }

    private redactSensitiveValues(value: unknown): unknown {
        if (Array.isArray(value)) {
            return value.map(item => this.redactSensitiveValues(item));
        }

        if (!this.isRecord(value)) {
            return value;
        }

        const redacted: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
            if (/(password|token|secret|api[_-]?key|authorization|cookie)/i.test(key)) {
                redacted[key] = '[REDACTED]';
            } else {
                redacted[key] = this.redactSensitiveValues(item);
            }
        }
        return redacted;
    }

    private withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`Self-healing timeout after ${timeout}ms`));
            }, timeout);

            promise
                .then(result => {
                    clearTimeout(timer);
                    resolve(result);
                })
                .catch(error => {
                    clearTimeout(timer);
                    reject(error);
                });
        });
    }

    private deepEqual(a: unknown, b: unknown): boolean {
        return JSON.stringify(a) === JSON.stringify(b);
    }

    private isRecord(value: unknown): value is Record<string, unknown> {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}

export const selfHealingManager = new SelfHealingManager();
