import type { AgentToolResult } from "@earendil-works/pi-agent-core";

export type HostTaskStatus = "running" | "completed" | "failed" | "killed";

export const HOST_PROTOCOL_VERSION = 2;

export interface NativeSessionContext {
    sessionId: string;
    sessionFile?: string;
    provider?: string;
    model?: string;
    thinkingLevel?: string;
}

export interface StartTaskRequest {
    id: string;
    command: string;
    displayCommand?: string;
    cwd: string;
    shellPath?: string;
    commandPrefix?: string;
    promoted: boolean;
    /** Registry owner; defaults to the native session id for older clients. */
    ownerSessionId?: string;
    /** Immediate parent for subagent crash adoption. */
    parentSessionId?: string;
    session: NativeSessionContext;
}

export interface HostTaskSnapshot {
    id: string;
    /** Current registry owner after session/subagent adoption. */
    ownerSessionId?: string;
    command: string;
    cwd: string;
    status: HostTaskStatus;
    promoted: boolean;
    announced: boolean;
    startedAt: number;
    completedAt?: number;
    exitCode?: number;
    logPath: string;
    updatesPath: string;
    resultPath: string;
    metaPath: string;
    result?: AgentToolResult<any>;
    error?: string;
    /** Full-log tee failure; command status remains independent. */
    logError?: string;
    /** Why the task was deliberately stopped. */
    stopReason?: string;
    lastUpdateSeq: number;
}

export interface HostUpdate {
    seq: number;
    result: AgentToolResult<any>;
}

export type ClientMessage =
    | { type: "hello"; ownerPid: number; ownerSessionId?: string; protocolVersion: number }
    | { type: "start"; requestId: string; task: StartTaskRequest }
    | { type: "attach"; requestId: string; taskId: string }
    | { type: "promote"; requestId: string; taskId: string }
    | { type: "stop"; requestId: string; taskId: string; reason?: string }
    | { type: "announce"; requestId: string; taskId: string }
    | { type: "detach"; requestId: string; ownerSessionId?: string; adoptToSessionId?: string }
    | { type: "release"; requestId: string; ownerSessionId: string }
    | { type: "shutdown"; requestId: string; keepPromoted: boolean; adoptToSessionId?: string; ownerSessionId?: string };

export type HostMessage =
    | { type: "ready"; hostId: string; pid: number; protocolVersion: number }
    | { type: "started"; requestId: string; snapshot: HostTaskSnapshot }
    | { type: "attached"; requestId: string; snapshot: HostTaskSnapshot }
    | { type: "update"; taskId: string; update: HostUpdate }
    | { type: "completed"; taskId: string; snapshot: HostTaskSnapshot }
    | { type: "promoted"; requestId: string; snapshot: HostTaskSnapshot }
    | { type: "stopped"; requestId: string; snapshot: HostTaskSnapshot }
    | { type: "announced"; requestId: string; snapshot: HostTaskSnapshot }
    | { type: "detached"; requestId: string }
    | { type: "released"; requestId: string }
    | { type: "releasing" }
    | { type: "shutdown-complete"; requestId: string }
    | { type: "error"; requestId?: string; message: string };

export interface HostCompletion {
    status: Exclude<HostTaskStatus, "running">;
    exitCode?: number;
    result?: AgentToolResult<any>;
    error?: string;
    /** Full-log tee failure; command status remains independent. */
    logError?: string;
    /** Why the task was deliberately stopped. */
    stopReason?: string;
}
