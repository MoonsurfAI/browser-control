import type { WebSocket } from 'ws';

export interface BrowserInstance {
    id: string;
    port: number;
    ws: WebSocket | null;
    userAgent: string;
    windowId: number;
    connectedAt: number;
    lastActivity: number;
    lastPong: number;
    /**
     * Managed profile the extension reports at registration, read from the
     * moonsurf-profile.json marker in its own staged copy. Undefined for
     * chrome/testing browsers, and for extension builds older than 2.1.0.
     */
    profileName?: string;
    /**
     * Which Chromium browser the extension runs in, as it detected it at
     * registration. Undefined for extension builds older than 2.1.2 and when
     * the extension could not tell.
     */
    browser?: BrowserBrand;
    /**
     * What the person calls this browser profile ("Work"), set in the
     * extension's popup. For display only: unlike profileName it never
     * identifies a managed profile or routes a task. Undefined when not set.
     */
    profileLabel?: string;
}

/** Browser brand reported by the extension, e.g. { name: 'Microsoft Edge', version: '142' }. */
export interface BrowserBrand {
    /** "Google Chrome", "Microsoft Edge", "Brave", "Opera", "Vivaldi", "Arc", "Chromium", "Yandex", or another brand string. */
    name: string;
    /** Major version, e.g. "142". */
    version?: string;
}

export interface RegistrationRequest {
    userAgent: string;
    windowId: number;
    profileName?: string;
    browser?: BrowserBrand;
}

/**
 * Error carrying a stable machine-readable code (PROFILE_RUNNING,
 * MAX_INSTANCES_REACHED, ...). The MCP/REST handlers surface `code` verbatim so
 * callers can branch on it instead of matching on message text.
 */
export class CodedError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = 'CodedError';
        this.code = code;
    }
}

/**
 * A managed chromium profile: a named, persistent user-data-dir under
 * ~/.moonsurf/profiles/<name>/. Persisted as profiles/<name>/profile.json.
 */
export interface ManagedProfile {
    name: string;
    createdAt: number;
    autostart: boolean;
}

/** A managed profile plus live state, as returned by the `profiles` action. */
export interface ManagedProfileStatus extends ManagedProfile {
    type: 'managed';
    running: boolean;
    instanceId?: string;
    userDataDir: string;
}

export interface RegistrationResponse {
    instanceId: string;
    port: number;
}

export interface ToolCallMessage {
    type: 'tool_call';
    id: string;
    name: string;
    args: Record<string, unknown>;
}

export interface ToolResultMessage {
    type: 'tool_result';
    id: string;
    result: unknown;
}

export interface ToolErrorMessage {
    type: 'tool_error';
    id: string;
    error: {
        code: string;
        message: string;
    };
}

export interface HelloMessage {
    type: 'hello';
    instanceId: string;
}

/** Sent after `hello` and whenever the person changes the name in the popup; an empty one clears it. */
export interface ProfileLabelMessage {
    type: 'profile_label';
    profileLabel: string;
}

export type ExtensionMessage = ToolResultMessage | ToolErrorMessage | HelloMessage | ProfileLabelMessage;
export type ServerMessage = ToolCallMessage;

export interface PendingCall {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
}

export type DownloadState = 'in_progress' | 'complete' | 'error';

export interface TrackedDownload {
    id: string;
    instanceId: string;
    filename: string;
    tempFilename?: string;
    filepath: string;
    state: DownloadState;
    bytesReceived: number;
    totalBytes: number;
    progress: number;
    startTime: number;
    endTime?: number;
    url?: string;
    error?: string;
}

export const config = {
    httpPort: 3300,
    instancePortStart: 3301,
    instancePortEnd: 3399,
    maxInstances: 99,
    callTimeout: 30000,
};

// ============================================================================
// Task Execution Types
// ============================================================================

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type CommandStatus = 'pending' | 'running' | 'success' | 'error' | 'skipped';

export interface TaskCommandInput {
    tool_name: string;
    intention: string;
    args: Record<string, unknown>;
}

export interface SelfHealingOptions {
    enabled?: boolean;
}

export type HealingEventStatus =
    | 'started'
    | 'context_collected'
    | 'model_requested'
    | 'model_response'
    | 'validation_failed'
    | 'retry_started'
    | 'retry_succeeded'
    | 'retry_failed'
    | 'gave_up'
    | 'skipped';

export interface HealingEvent {
    id: string;
    taskId: string;
    commandId: string;
    commandIndex: number;
    attempt: number;
    status: HealingEventStatus;
    timestamp: number;
    model?: string;
    reason?: string;
    outcome?: 'success' | 'failed' | 'skipped';
    validationErrors?: string[];
    proposedCommands?: TaskCommandInput[];
    acceptedCommands?: TaskCommandInput[];
    error?: {
        code: string;
        message: string;
    };
    context?: {
        url?: string;
        origin?: string;
        title?: string;
        viewportElements?: number;
        screenshotIncluded?: boolean;
    };
}

export interface HealingSummary {
    attempted: boolean;
    attempts: number;
    succeeded: boolean;
    lastStatus?: HealingEventStatus;
}

/**
 * A command failure plus where the browser was when it happened.
 *
 * There is deliberately no login-wall detector: recognising one is site-specific
 * and fails in both directions. The actionable fact is the page the browser was
 * sitting on, so a failure on a profile whose session expired reads as
 * `url: .../login` instead of a generic timeout.
 */
export interface CommandError {
    code: string;
    message: string;
    context?: {
        url?: string;
        title?: string;
    };
}

export interface TaskError extends CommandError {
    commandId?: string;
}

export interface TaskCommand {
    id: string;
    tool_name: string;
    intention: string;
    args: Record<string, unknown>;
    status: CommandStatus;
    startedAt?: number;
    completedAt?: number;
    result?: unknown;
    error?: CommandError;
    healedBy?: string[];
}

export interface Task {
    id: string;
    instanceId: string;
    /**
     * Managed profile the task was routed to, resolved at submit time. Absent
     * for instances that report no profile (chrome/testing browsers, or an
     * extension build older than 2.1.0).
     */
    profile?: string;
    name: string;
    intention: string;
    commands: TaskCommand[];
    status: TaskStatus;
    currentCommandIndex: number;
    createdAt: number;
    startedAt?: number;
    completedAt?: number;
    error?: TaskError;
    metadata?: Record<string, unknown>;
    selfHealing?: {
        enabled: boolean;
    };
    healingEvents: HealingEvent[];
}

// ============================================================================
// Task WebSocket Protocol Messages
// ============================================================================

export interface TaskSubmitMessage {
    type: 'task_submit';
    task_name: string;
    task_intention: string;
    instanceId?: string;
    /**
     * Managed profile to run against, used when no instanceId is given. Lets a
     * caller address a browser by a name it chose instead of an instanceId that
     * changes on every extension re-registration.
     */
    profile?: string;
    commands: TaskCommandInput[];
    self_healing?: SelfHealingOptions;
    metadata?: Record<string, unknown>;
}

export interface TaskSubmitResponseMessage {
    type: 'task_submit_response';
    taskId: string;
    status: 'accepted' | 'rejected';
    error?: string;
    /** Machine-readable reason for a rejection (PROFILE_UNKNOWN, MAX_INSTANCES_REACHED, ...). */
    errorCode?: string;
    queuePosition?: number;
    /** Instance the task was routed to, which auto-launch may have just started. */
    instanceId?: string;
    profile?: string;
}

export interface TaskProgressMessage {
    type: 'task_progress';
    taskId: string;
    commandId: string;
    commandIndex: number;
    totalCommands: number;
    status: CommandStatus;
    timestamp: number;
    tool_name: string;
    intention: string;
    result?: unknown;
    error?: CommandError;
    healingSummary?: HealingSummary;
}

export interface TaskHealingEventMessage extends HealingEvent {
    type: 'task_healing_event';
}

export interface TaskCompleteMessage {
    type: 'task_complete';
    taskId: string;
    status: 'completed' | 'failed' | 'cancelled';
    timestamp: number;
    summary: {
        totalCommands: number;
        successfulCommands: number;
        failedCommandIndex?: number;
        duration: number;
        healingSummary?: HealingSummary;
    };
    error?: TaskError;
    results: Array<{
        commandId: string;
        status: CommandStatus;
        result?: unknown;
        error?: CommandError;
        healedBy?: string[];
    }>;
}

export interface TaskListRequestMessage {
    type: 'task_list';
    instanceId?: string;
    status?: TaskStatus | 'all';
}

export interface TaskListResponseMessage {
    type: 'task_list_response';
    tasks: Array<{
        id: string;
        name: string;
        status: TaskStatus;
        instanceId: string;
        profile?: string;
        currentCommandIndex: number;
        totalCommands: number;
        createdAt: number;
        startedAt?: number;
        healingSummary?: HealingSummary;
    }>;
}

export interface TaskStatusRequestMessage {
    type: 'task_status';
    taskId: string;
}

export interface TaskStatusResponseMessage {
    type: 'task_status_response';
    task: Task | null;
    error?: string;
}

export interface TaskCancelRequestMessage {
    type: 'task_cancel';
    taskId: string;
}

export interface TaskCancelResponseMessage {
    type: 'task_cancel_response';
    taskId: string;
    success: boolean;
    error?: string;
}

export interface TaskSubscribeMessage {
    type: 'subscribe_task';
    taskId: string;
}

export interface TaskSubscribeInstanceMessage {
    type: 'subscribe_instance';
    instanceId: string;
}

export interface TaskSubscribeAckMessage {
    type: 'subscribe_ack';
    taskId?: string;
    instanceId?: string;
}

export type TaskClientMessage =
    | TaskSubmitMessage
    | TaskListRequestMessage
    | TaskStatusRequestMessage
    | TaskCancelRequestMessage
    | TaskSubscribeMessage
    | TaskSubscribeInstanceMessage;

export type TaskServerMessage =
    | TaskSubmitResponseMessage
    | TaskProgressMessage
    | TaskHealingEventMessage
    | TaskCompleteMessage
    | TaskListResponseMessage
    | TaskStatusResponseMessage
    | TaskCancelResponseMessage
    | TaskSubscribeAckMessage;
