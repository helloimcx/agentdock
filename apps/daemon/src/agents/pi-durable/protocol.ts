/** Private worker DTOs. No Chord/Pi types escape this boundary. */
export interface DurableConfig {
  agentType: string; workspaceId: string; command: string; args: string[];
  workDir: string; model: string; env: Record<string,string>;
  sandbox?: {enabled?:boolean};
  memoryProvider?: {type:'native'}|{type:'mcp';server:string};
  mcpServers?: Array<{name?:string;type?:'stdio'|'sse'|'http';url?:string;headers?:Record<string,string>;enabled?:boolean}>;
}
export interface DurableSubmit {threadId:string;coreSubmissionId:string;coreRunId:string;prompt:string;config:DurableConfig}
export interface DurableWriteRequest {requestId:string;threadId:string;coreSubmissionId:string;coreRunId:string;path:string;content:string}
export type DurableWriteDecision = {ok:true;message:string}|{ok:false;error:string}
export interface DurableBinding {threadId:string;conversationId:number;boundary:string;live:boolean}
export interface DurableModelUsage {entryId:string;modelId?:string;usage:{input:number;output:number;cacheRead:number;cacheWrite:number;totalTokens:number}|null}
export interface DurableMetering {submissionId:string;complete:boolean;entries:DurableModelUsage[]}
export interface DurableResult {conversationId:string;durableSubmissionId:string;status:'done'|'unanswered';answer:string;reason?:string;usage:unknown;metering?:DurableMetering}
export interface DurableView {threadId:string;coreSubmissionId?:string;conversationId:number;partial:string;tools:Array<{callId:string;name:string;status:string;output?:string}>;usage:unknown}
export interface DurableRequest {id:number;method:string;params:unknown}
export interface DurableResponse {id:number;ok:boolean;result?:unknown;error?:string}
