/**
 * Task Manager
 *
 * Manages task queues, execution, and progress reporting for browser automation tasks.
 * Each browser instance has its own task queue to prevent conflicts.
 */

import { EventEmitter } from 'events';
import { instanceManager } from './instance-manager.js';
import { handleMCPRequest } from './mcp-handler.js';
import { browserLauncher } from './browser-launcher.js';
import { profileManager } from './profile-manager.js';
import { getConfig } from './config.js';
import { selfHealingManager } from './self-healing-manager.js';
import { CodedError } from './types.js';
import type {
    CommandError,
    HealingEvent,
    HealingSummary,
    Task,
    TaskCommand,
    TaskCommandInput,
    TaskStatus,
    CommandStatus,
    TaskSubmitMessage,
    TaskHealingEventMessage,
    TaskProgressMessage,
    TaskCompleteMessage,
} from './types.js';

interface TaskQueue {
    instanceId: string;
    tasks: Task[];
    isProcessing: boolean;
}

interface RoutingTarget {
    instanceId: string;
    profile?: string;
}

interface RoutingFailure {
    error: string;
    code: string;
}

export interface SubmitAccepted {
    taskId: string;
    queuePosition: number;
    instanceId: string;
    profile?: string;
}

export interface SubmitRejected {
    error: string;
    code: string;
}

export type SubmitResult = SubmitAccepted | SubmitRejected;

/**
 * Best-effort page context on a failed command adds a browser round-trip to an
 * already-failing path, so it is kept well under the command timeout.
 */
const FAILURE_CONTEXT_TIMEOUT_MS = 5000;

interface MCPRequest {
    jsonrpc: '2.0';
    id: string | number;
    method: string;
    params?: Record<string, unknown>;
}

interface MCPResponse {
    jsonrpc: '2.0';
    id: string | number;
    result?: {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
    };
    error?: { code: number; message: string };
}

class TaskManager extends EventEmitter {
    private queues = new Map<string, TaskQueue>();
    private tasks = new Map<string, Task>();
    private taskIdCounter = 0;
    /** In-flight auto-launches, keyed by profile - see resolveByProfile(). */
    private autoLaunches = new Map<string, Promise<RoutingTarget | RoutingFailure>>();

    /**
     * Submit a new task for execution.
     *
     * Async because routing by profile may have to start the browser first.
     */
    async submitTask(message: TaskSubmitMessage): Promise<SubmitResult> {
        const config = getConfig();

        // Validate commands before routing: an empty task must not be able to
        // boot a browser through auto-launch.
        if (!message.commands || message.commands.length === 0) {
            return { error: 'No commands provided', code: 'NO_COMMANDS' };
        }

        const target = await this.resolveTarget(message);
        if ('error' in target) {
            return target;
        }
        const { instanceId, profile } = target;

        // Check queue size
        const queue = this.queues.get(instanceId);
        if (queue && queue.tasks.length >= config.tasks.maxQueueSize) {
            return {
                error: `Queue full: max ${config.tasks.maxQueueSize} tasks allowed`,
                code: 'QUEUE_FULL',
            };
        }

        // Create task
        const taskId = `task_${Date.now()}_${(++this.taskIdCounter).toString(36)}`;
        const commands: TaskCommand[] = message.commands.map((cmd, index) => ({
            id: `${taskId}_cmd_${index}`,
            tool_name: cmd.tool_name,
            intention: cmd.intention,
            args: cmd.args,
            status: 'pending' as CommandStatus,
        }));

        const task: Task = {
            id: taskId,
            instanceId,
            profile,
            name: message.task_name,
            intention: message.task_intention,
            commands,
            status: 'queued',
            currentCommandIndex: 0,
            createdAt: Date.now(),
            metadata: message.metadata,
            selfHealing: {
                enabled: message.self_healing?.enabled ?? config.selfHealing.enabled,
            },
            healingEvents: [],
        };

        // Store task
        this.tasks.set(taskId, task);

        // Add to queue
        let taskQueue = this.queues.get(instanceId);
        if (!taskQueue) {
            taskQueue = { instanceId, tasks: [], isProcessing: false };
            this.queues.set(instanceId, taskQueue);
        }
        taskQueue.tasks.push(task);
        const queuePosition = taskQueue.tasks.length;

        console.error(`[TaskManager] Task ${taskId} queued for instance ${instanceId}${profile ? ` (profile ${profile})` : ''} (position: ${queuePosition})`);

        // Start processing on next tick to allow caller to subscribe first
        setImmediate(() => this.processQueue(instanceId));

        return { taskId, queuePosition, instanceId, profile };
    }

    /**
     * Queued plus currently running tasks for an instance. Exposed so callers
     * choosing between instances of different profiles can pick the least
     * loaded one.
     */
    getQueueDepth(instanceId: string): number {
        return this.queues.get(instanceId)?.tasks.length ?? 0;
    }

    /**
     * Pick the browser a task runs on: explicit instanceId wins, then profile
     * name, then today's first-connected fallback.
     *
     * Routing by name exists because instanceIds are not durable - the
     * extension mints a new one on every service-worker restart - so anything
     * scheduled (n8n) cannot hold onto one.
     */
    private async resolveTarget(message: TaskSubmitMessage): Promise<RoutingTarget | RoutingFailure> {
        if (message.instanceId) {
            const instance = instanceManager.getInstance(message.instanceId);
            if (!instance || !instance.ws || instance.ws.readyState !== 1) {
                return {
                    error: `Instance not connected: ${message.instanceId}`,
                    code: 'INSTANCE_NOT_CONNECTED',
                };
            }
            return { instanceId: instance.id, profile: instance.profileName };
        }

        if (message.profile) {
            return this.resolveByProfile(message.profile);
        }

        const firstInstance = instanceManager.getFirstConnectedInstance();
        if (!firstInstance) {
            return { error: 'No connected browser instances', code: 'NO_INSTANCES' };
        }
        return { instanceId: firstInstance.id, profile: firstInstance.profileName };
    }

    private async resolveByProfile(profile: string): Promise<RoutingTarget | RoutingFailure> {
        try {
            profileManager.validateName(profile);
        } catch (error) {
            return this.routingFailure(error);
        }

        const running = this.findLeastLoadedInstance(profile);
        if (running) {
            return { instanceId: running, profile };
        }

        if (!getConfig().browser.launchEnabled) {
            return {
                error: `No running browser for profile "${profile}". This server does not start browsers (MOONSURF_BROWSER_LAUNCH=off).`,
                code: 'PROFILE_NOT_RUNNING',
            };
        }

        if (!getConfig().tasks.autoLaunchProfile) {
            return {
                error: `No running browser for profile "${profile}" and auto-launch is disabled (TASKS_AUTO_LAUNCH_PROFILE=false).`,
                code: 'PROFILE_NOT_RUNNING',
            };
        }

        if (!profileManager.exists(profile)) {
            // Profiles are provisioned by a human who logs each one in once, so
            // a task naming an unknown profile is a typo, not a request to
            // create an empty and therefore logged-out browser.
            return {
                error: `Unknown profile "${profile}". Known profiles: ${profileManager.listManagedProfiles().map(p => p.name).join(', ') || '(none)'}.`,
                code: 'PROFILE_NOT_FOUND',
            };
        }

        return this.autoLaunchProfile(profile);
    }

    /**
     * Several instances can report the same profile only transiently (a browser
     * whose service worker restarted before the old registration timed out),
     * but when they do, the shallower queue is the right one to feed.
     */
    private findLeastLoadedInstance(profile: string): string | null {
        const reported = instanceManager.getInstancesByProfile(profile);
        if (reported.length > 0) {
            return reported.reduce((best, inst) =>
                this.getQueueDepth(inst.id) < this.getQueueDepth(best.id) ? inst : best
            ).id;
        }

        // Extension builds older than 2.1.0 report no profile name, so the
        // launcher's own bookkeeping is the only identity available; without
        // this an auto-launch would just collide with the running browser's
        // SingletonLock.
        const launched = browserLauncher.getManagedProfileInstanceId(profile);
        if (launched) {
            const instance = instanceManager.getInstance(launched);
            if (instance?.ws && instance.ws.readyState === 1) {
                return instance.id;
            }
        }

        return null;
    }

    /**
     * Launches for one profile are shared: a fan-out of submissions right after
     * a restart would otherwise have every task but the first fail with
     * PROFILE_RUNNING against the browser its sibling just started.
     */
    private autoLaunchProfile(profile: string): Promise<RoutingTarget | RoutingFailure> {
        const inFlight = this.autoLaunches.get(profile);
        if (inFlight) {
            return inFlight;
        }

        console.error(`[TaskManager] Auto-launching profile "${profile}" for an incoming task`);
        const launch = browserLauncher.launch({ mode: 'chromium', profile })
            .then((result): RoutingTarget | RoutingFailure => {
                if (result.type !== 'launched') {
                    return { error: result.message, code: 'PROFILE_SELECTION_REQUIRED' };
                }
                return { instanceId: result.id, profile };
            })
            .catch((error): RoutingFailure => this.routingFailure(error))
            .finally(() => {
                this.autoLaunches.delete(profile);
            });

        this.autoLaunches.set(profile, launch);
        return launch;
    }

    private routingFailure(error: unknown): RoutingFailure {
        return {
            error: error instanceof Error ? error.message : String(error),
            code: error instanceof CodedError ? error.code : 'ROUTING_ERROR',
        };
    }

    /**
     * Process tasks in queue for an instance
     */
    private async processQueue(instanceId: string): Promise<void> {
        const queue = this.queues.get(instanceId);
        if (!queue || queue.isProcessing) {
            return;
        }

        queue.isProcessing = true;

        while (queue.tasks.length > 0) {
            const task = queue.tasks[0];

            // Skip if task was cancelled
            if (task.status === 'cancelled') {
                queue.tasks.shift();
                continue;
            }

            await this.executeTask(task);
            queue.tasks.shift();
        }

        queue.isProcessing = false;
    }

    /**
     * Execute a single task
     */
    private async executeTask(task: Task): Promise<void> {
        task.status = 'running';
        task.startedAt = Date.now();

        console.error(`[TaskManager] Starting task ${task.id}: ${task.name}`);

        for (let i = 0; i < task.commands.length; i++) {
            // Check if task was cancelled (can happen from another async context)
            if ((task.status as TaskStatus) === 'cancelled') {
                this.markRemainingCommandsSkipped(task, i);
                break;
            }

            const command = task.commands[i];
            task.currentCommandIndex = i;

            await this.executeCommand(task, command, i);

            // Stop on error
            if (command.status === 'error') {
                const healed = await this.trySelfHeal(task, command, i);
                if (healed) {
                    i = i - 1;
                    continue;
                }

                task.status = 'failed';
                task.error = {
                    code: command.error?.code || 'COMMAND_FAILED',
                    message: command.error?.message || 'Command execution failed',
                    context: command.error?.context,
                    commandId: command.id,
                };
                this.markRemainingCommandsSkipped(task, i + 1);
                break;
            }
        }

        // Finalize task
        task.completedAt = Date.now();
        if (task.status === 'running') {
            task.status = 'completed';
        }

        // Emit completion event
        this.emitTaskComplete(task);
        console.error(`[TaskManager] Task ${task.id} ${task.status} (${task.completedAt - task.startedAt!}ms)`);
    }

    /**
     * Execute a single command
     */
    private async executeCommand(task: Task, command: TaskCommand, index: number): Promise<void> {
        const config = getConfig();

        command.status = 'running';
        command.startedAt = Date.now();

        // Emit progress: running
        this.emitProgress(task, command, index);

        try {
            // Build MCP request
            const mcpRequest: MCPRequest = {
                jsonrpc: '2.0',
                id: `${task.id}_${command.id}`,
                method: 'tools/call',
                params: {
                    name: command.tool_name,
                    arguments: {
                        ...command.args,
                        instanceId: task.instanceId,
                    },
                },
            };

            // Execute with timeout
            const result = await this.executeWithTimeout(
                handleMCPRequest(mcpRequest) as Promise<MCPResponse>,
                config.tasks.commandTimeout
            );

            // Check for MCP-level errors
            if (result.error) {
                throw new Error(result.error.message);
            }

            // Check for tool-level errors in result content
            if (result.result?.isError) {
                const content = result.result.content;
                if (Array.isArray(content) && content[0]?.text) {
                    try {
                        const parsed = JSON.parse(content[0].text);
                        if (parsed.error) {
                            throw new Error(parsed.error.message || 'Tool returned error');
                        }
                    } catch (parseError) {
                        if (parseError instanceof SyntaxError) {
                            // Not JSON, use raw text
                            throw new Error(content[0].text);
                        }
                        throw parseError;
                    }
                }
                throw new Error('Tool returned error');
            }

            command.status = 'success';
            command.result = result.result;
            command.completedAt = Date.now();

            // Emit progress: success
            this.emitProgress(task, command, index);
            this.emitHealingOutcome(task, command, index, true, 'Healed command completed successfully');

        } catch (error) {
            command.status = 'error';
            command.error = {
                code: 'EXECUTION_ERROR',
                message: error instanceof Error ? error.message : String(error),
                context: await this.collectFailureContext(task.instanceId),
            };
            command.completedAt = Date.now();

            // Emit progress: error
            this.emitProgress(task, command, index);
            this.emitHealingOutcome(task, command, index, false, command.error.message);

            const where = command.error.context?.url ? ` at ${command.error.context.url}` : '';
            console.error(`[TaskManager] Command ${command.id} failed${where}: ${command.error.message}`);
        }
    }

    /**
     * Where the browser was when a command failed. A profile whose session
     * expired fails on whatever the site redirects to, and re-login is manual,
     * so the URL is what tells an operator to go log that profile back in
     * rather than hunt for a broken selector.
     */
    private async collectFailureContext(instanceId: string): Promise<CommandError['context']> {
        const instance = instanceManager.getInstance(instanceId);
        if (!instance?.ws || instance.ws.readyState !== 1) {
            // The usual cause of a failed command is a browser that went away;
            // asking it where it is would only wait out another timeout.
            return undefined;
        }

        try {
            const page = await selfHealingManager.collectPageContext(instanceId, FAILURE_CONTEXT_TIMEOUT_MS);
            if (!page.url && !page.title) {
                return undefined;
            }
            return { url: page.url, title: page.title };
        } catch {
            return undefined;
        }
    }

    /**
     * Ask the AI self-healing layer to rewrite the failed command and task suffix.
     */
    private async trySelfHeal(task: Task, command: TaskCommand, index: number): Promise<boolean> {
        const config = getConfig();
        const attempt = this.getHealingAttemptCount(task, index) + 1;

        if (attempt > config.selfHealing.maxAttempts) {
            const attemptId = `heal_${task.id}_${index}_${attempt}`;
            this.recordHealingEvent(task, {
                id: attemptId,
                taskId: task.id,
                commandId: command.id,
                commandIndex: index,
                attempt,
                status: 'gave_up',
                timestamp: Date.now(),
                outcome: 'failed',
                reason: `Self-healing attempt budget exhausted (${config.selfHealing.maxAttempts})`,
            });
            return false;
        }

        const result = await selfHealingManager.planRepair({
            task,
            command,
            commandIndex: index,
            attempt,
            emitEvent: event => this.recordHealingEvent(task, event),
        });

        if (!result.recovered || !result.commands || !result.attemptId) {
            return false;
        }

        this.applyHealedCommands(task, index, result.commands, result.attemptId);
        return true;
    }

    /**
     * Replace the failed command and remainder with the validated AI rewrite.
     */
    private applyHealedCommands(
        task: Task,
        failedIndex: number,
        rewrittenCommands: TaskCommandInput[],
        healingAttemptId: string
    ): void {
        const prefix = task.commands.slice(0, failedIndex);
        const suffix = rewrittenCommands.slice(failedIndex).map((cmd, offset): TaskCommand => {
            const index = failedIndex + offset;
            return {
                id: `${task.id}_cmd_${index}`,
                tool_name: cmd.tool_name,
                intention: cmd.intention,
                args: cmd.args,
                status: 'pending' as CommandStatus,
                healedBy: [healingAttemptId],
            };
        });

        task.commands = [...prefix, ...suffix];
        task.currentCommandIndex = failedIndex;
    }

    private getHealingAttemptCount(task: Task, commandIndex: number): number {
        return task.healingEvents.filter(event =>
            event.commandIndex === commandIndex && event.status === 'started'
        ).length;
    }

    private emitHealingOutcome(
        task: Task,
        command: TaskCommand,
        index: number,
        succeeded: boolean,
        reason: string
    ): void {
        const attemptId = command.healedBy?.[command.healedBy.length - 1];
        if (!attemptId) return;

        const alreadyRecorded = task.healingEvents.some(event =>
            event.id === attemptId && (event.status === 'retry_succeeded' || event.status === 'retry_failed')
        );
        if (alreadyRecorded) return;

        const startedEvent = task.healingEvents.find(event =>
            event.id === attemptId && event.status === 'started'
        );

        this.recordHealingEvent(task, {
            id: attemptId,
            taskId: task.id,
            commandId: command.id,
            commandIndex: index,
            attempt: startedEvent?.attempt || 0,
            status: succeeded ? 'retry_succeeded' : 'retry_failed',
            timestamp: Date.now(),
            outcome: succeeded ? 'success' : 'failed',
            reason,
        });
    }

    /**
     * Execute a promise with timeout
     */
    private executeWithTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error(`Command timeout after ${timeout}ms`));
            }, timeout);

            promise
                .then((result) => {
                    clearTimeout(timer);
                    resolve(result);
                })
                .catch((error) => {
                    clearTimeout(timer);
                    reject(error);
                });
        });
    }

    /**
     * Mark remaining commands as skipped
     */
    private markRemainingCommandsSkipped(task: Task, fromIndex: number): void {
        for (let i = fromIndex; i < task.commands.length; i++) {
            task.commands[i].status = 'skipped';
        }
    }

    /**
     * Emit progress event
     */
    private emitProgress(task: Task, command: TaskCommand, index: number): void {
        const progressMessage: TaskProgressMessage = {
            type: 'task_progress',
            taskId: task.id,
            commandId: command.id,
            commandIndex: index,
            totalCommands: task.commands.length,
            status: command.status,
            timestamp: Date.now(),
            tool_name: command.tool_name,
            intention: command.intention,
            result: command.status === 'success' ? command.result : undefined,
            error: command.status === 'error' ? command.error : undefined,
            healingSummary: this.getHealingSummary(task),
        };

        this.emit('progress', progressMessage);
    }

    /**
     * Emit and persist a self-healing event.
     */
    private recordHealingEvent(task: Task, event: HealingEvent): void {
        task.healingEvents.push(event);

        const message: TaskHealingEventMessage = {
            type: 'task_healing_event',
            ...event,
        };

        this.emit('healing', message);
    }

    private getHealingSummary(task: Task): HealingSummary {
        const attempts = task.healingEvents.filter(event => event.status === 'started').length;
        const succeeded = task.healingEvents.some(event => event.status === 'retry_succeeded');
        const lastStatus = task.healingEvents[task.healingEvents.length - 1]?.status;

        return {
            attempted: attempts > 0,
            attempts,
            succeeded,
            lastStatus,
        };
    }

    /**
     * Emit task complete event
     */
    private emitTaskComplete(task: Task): void {
        const successCount = task.commands.filter(c => c.status === 'success').length;
        const failedIndex = task.commands.findIndex(c => c.status === 'error');

        const completeMessage: TaskCompleteMessage = {
            type: 'task_complete',
            taskId: task.id,
            status: task.status as 'completed' | 'failed' | 'cancelled',
            timestamp: Date.now(),
            summary: {
                totalCommands: task.commands.length,
                successfulCommands: successCount,
                failedCommandIndex: failedIndex >= 0 ? failedIndex : undefined,
                duration: task.completedAt! - task.startedAt!,
                healingSummary: this.getHealingSummary(task),
            },
            error: task.error,
            results: task.commands.map(c => ({
                commandId: c.id,
                status: c.status,
                result: c.result,
                error: c.error,
                healedBy: c.healedBy,
            })),
        };

        this.emit('complete', completeMessage);
    }

    /**
     * Cancel a task
     */
    cancelTask(taskId: string): boolean {
        const task = this.tasks.get(taskId);
        if (!task) {
            return false;
        }

        if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
            return false;
        }

        task.status = 'cancelled';
        task.completedAt = Date.now();
        task.error = {
            code: 'CANCELLED',
            message: 'Task cancelled by user',
        };

        // Mark any running or pending commands as skipped
        for (const command of task.commands) {
            if (command.status === 'running' || command.status === 'pending') {
                command.status = 'skipped';
                if (!command.completedAt) {
                    command.completedAt = Date.now();
                }
            }
        }

        console.error(`[TaskManager] Task ${taskId} cancelled`);
        return true;
    }

    /**
     * Get task by ID
     */
    getTask(taskId: string): Task | undefined {
        return this.tasks.get(taskId);
    }

    /**
     * Get instance for a task
     */
    getInstance(instanceId: string) {
        return instanceManager.getInstance(instanceId);
    }

    /**
     * List tasks for an instance
     */
    listTasks(instanceId?: string, status?: TaskStatus | 'all'): Task[] {
        let tasks = Array.from(this.tasks.values());

        if (instanceId) {
            tasks = tasks.filter(t => t.instanceId === instanceId);
        }

        if (status && status !== 'all') {
            tasks = tasks.filter(t => t.status === status);
        }

        return tasks.sort((a, b) => b.createdAt - a.createdAt);
    }

    /**
     * Clean up completed/failed tasks older than specified age
     */
    cleanupTasks(maxAge: number = 3600000): number {
        const cutoff = Date.now() - maxAge;
        let cleaned = 0;

        for (const [taskId, task] of this.tasks) {
            if (
                (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') &&
                task.completedAt &&
                task.completedAt < cutoff
            ) {
                this.tasks.delete(taskId);
                cleaned++;
            }
        }

        return cleaned;
    }

    /**
     * Handle instance disconnection - fail running/queued tasks
     */
    handleInstanceDisconnect(instanceId: string): void {
        const queue = this.queues.get(instanceId);
        if (queue) {
            for (const task of queue.tasks) {
                if (task.status === 'queued' || task.status === 'running') {
                    task.status = 'failed';
                    task.error = {
                        code: 'INSTANCE_DISCONNECTED',
                        message: 'Browser instance disconnected',
                    };
                    task.completedAt = Date.now();
                    this.emitTaskComplete(task);
                }
            }
            queue.tasks = [];
            queue.isProcessing = false;
        }

        // Also fail any running tasks for this instance that might not be in queue
        for (const task of this.tasks.values()) {
            if (task.instanceId === instanceId && task.status === 'running') {
                task.status = 'failed';
                task.error = {
                    code: 'INSTANCE_DISCONNECTED',
                    message: 'Browser instance disconnected',
                };
                task.completedAt = Date.now();
                this.emitTaskComplete(task);
            }
        }
    }
}

export const taskManager = new TaskManager();

// Register disconnect callback with instance manager
instanceManager.onDisconnect((instanceId: string) => {
    taskManager.handleInstanceDisconnect(instanceId);
});

// Cleanup old tasks every hour
setInterval(() => {
    const cleaned = taskManager.cleanupTasks();
    if (cleaned > 0) {
        console.error(`[TaskManager] Cleaned up ${cleaned} old tasks`);
    }
}, 3600000);
