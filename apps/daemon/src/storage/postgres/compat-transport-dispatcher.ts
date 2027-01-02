import { createHash, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { LocalCoreProjectConfig, AcpSessionState } from '../../router/workspace-router-types.js';
import { LocalCoreAcpTransport } from '../../acp/local-core-acp-transport.js';
import { submissionBoundary } from '../../acp/thread-submission-dispatcher.js';
import { canonicalSubmissionJson, type ThreadSubmission } from '../../acp/store/submission-store.js';
import { PgAcpMessageAdmissionPort, type CompatClaim, type CompatRuntimeBinding } from './acp-message-admission-port.js';

const MAX_REPLY_CHARS=1_000_000;
type PromptPayload={input?:unknown;boundaryFingerprint?:string;requiresRuntimeEnv?:boolean;isCommand?:boolean;permissionMode?:unknown;resumeOptions?:unknown};
function compatibilitySessionKey(binding:CompatRuntimeBinding,config:LocalCoreProjectConfig) {
 const digest=createHash('sha256').update(canonicalSubmissionJson({scope:[binding.workspaceId,binding.threadId,binding.runtimeType],launch:config})).digest('hex');
 return 'pg-compat-session:v1:'+digest;
}
function assertNoUnsupportedOptions(payload:PromptPayload) {
 if(payload.permissionMode!==undefined&&payload.permissionMode!==null&&payload.permissionMode!=='')throw Error('Compatibility permission mode requires an authoritative adapter.');
 const options=payload.resumeOptions;
 if(options!==undefined&&(typeof options!=='object'||options===null||Array.isArray(options)||Object.keys(options).length))
  throw Error('Compatibility resume routing and overrides require an authoritative adapter.');
}
function exactTextPrompt(raw:unknown) {
 if(typeof raw==='string')return raw;
 if(!raw||typeof raw!=='object')throw Error('Compatibility text prompt boundary is unavailable.');
 const input=raw as {displayText?:unknown;contentParts?:unknown};
 if(typeof input.displayText!=='string'||!Array.isArray(input.contentParts)||input.contentParts.length!==1)
  throw Error('Compatibility prompt boundary requires exactly one matching text part.');
 const part=input.contentParts[0];
 if(!part||typeof part!=='object'||part.type!=='text'||typeof part.text!=='string'||part.text!==input.displayText)
  throw Error('Compatibility actual text does not match the persisted prompt boundary.');
 return part.text as string;
}
function assertLaunchBoundary(payload:PromptPayload,submission:ThreadSubmission,binding:CompatRuntimeBinding,config:LocalCoreProjectConfig) {
 if(!payload||typeof payload!=='object'||payload.boundaryFingerprint!==submissionBoundary(config)||payload.requiresRuntimeEnv
  ||submission.runtimeType!==config.agentType||binding.runtimeType!==config.agentType||binding.workspaceId!==config.workspaceId)
  throw Error('Compatibility launch boundary changed or is unavailable.');
}
function assertSupportedEffects(payload:PromptPayload,submission:ThreadSubmission,config:LocalCoreProjectConfig) {
 if(payload.isCommand||submission.operationKind!=='message'||!submission.taskId|| (config.execution&&config.execution.mode!=='local')
  ||config.sandbox?.enabled||config.mcpServers?.some(s=>s.enabled!==false)||config.memoryProvider?.type==='mcp')
  throw Error('Compatibility transport does not yet support command, permission, mesh, sandbox or MCP effects.');
}
function validateBoundary(submission:ThreadSubmission,binding:CompatRuntimeBinding,config:LocalCoreProjectConfig,persistedContent:string) {
 const payload=submission.payload as PromptPayload;
 assertLaunchBoundary(payload,submission,binding,config);
 assertSupportedEffects(payload,submission,config);
 assertNoUnsupportedOptions(payload);
 if(binding.sessionId&&(!binding.supportsLoad||binding.providerKey!==compatibilitySessionKey(binding,config)))
  throw Error('Compatibility stored session boundary requires explicit reconciliation.');
 const text=exactTextPrompt(payload.input);
 if(!text.trim()||text!==persistedContent||text.trimStart().startsWith('/'))throw Error('Compatibility persisted text prompt boundary changed or requires a command adapter.');
 return {type:'text' as const,text};
}
function isTextChunk(update:any):update is {content:{text:string}} {
 return update?.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text'&&typeof update.content.text==='string';
}
function isToolUpdate(update:any) {return update?.sessionUpdate==='tool_call'||update?.sessionUpdate==='tool_call_update';}
class CompatibilityResponseBuffer {
 prompting=false;
 answer='';
 private violation:Error|undefined;
 deny(transport:LocalCoreAcpTransport,active:AcpSessionState,error:Error){
  this.violation??=error;
  transport.closeSessionWithError(active,error);
 }
 assertValid(){if(this.violation)throw this.violation;}
 notification(transport:LocalCoreAcpTransport,active:AcpSessionState,packet:any) {
  if(!this.prompting||packet?.method!=='session/update')return;
  if(packet.params?.sessionId!==active.sessionId)return this.deny(transport,active,Error('Compatibility session notification identity mismatch.'));
  const update=packet.params?.update;
  if(isTextChunk(update)) {
   if(this.answer.length+update.content.text.length>MAX_REPLY_CHARS)return this.deny(transport,active,Error('Compatibility response size exceeded.'));
   this.answer+=update.content.text;
  }else if(isToolUpdate(update))this.deny(transport,active,Error('Compatibility tool execution requires its authoritative adapter.'));
 }
 createTransport():LocalCoreAcpTransport {
  const transport=new LocalCoreAcpTransport({
   onAgentRequest:active=>this.deny(transport,active,Error('Compatibility permission and external requests require their authoritative adapter.')),
   onAgentNotification:(active,packet)=>this.notification(transport,active,packet),
   onSessionClosed:(active,error)=>transport.closeSessionWithError(active,error),
  });
  return transport;
 }
}
const CHILD_TERM_GRACE_MS=1000;
const CHILD_KILL_GRACE_MS=1000;
function childExited(child:ChildProcess){return child.exitCode!==null||child.signalCode!==null||child.pid===undefined;}
function waitForOwnedChildExit(child:ChildProcess,timeoutMs:number):Promise<boolean>{
 if(childExited(child))return Promise.resolve(true);
 return new Promise(resolve=>{
  const done=(exited:boolean)=>{clearTimeout(timer);child.off('exit',onExit);resolve(exited);};
  const onExit=()=>done(true);
  const timer=setTimeout(()=>done(childExited(child)),timeoutMs);
  child.once('exit',onExit);
  if(childExited(child))done(true);
 });
}
async function stopOwnedChild(transport:LocalCoreAcpTransport,session:AcpSessionState) {
 const child=session.child;
 transport.closeSession(session,'Compatibility prompt ended.');
 if(await waitForOwnedChildExit(child,CHILD_TERM_GRACE_MS))return;
 // ChildProcess is the exact process we spawned; never signal an arbitrary PID,
 // process group or external runtime. The child itself is not a sandbox.
 if(!childExited(child))child.kill('SIGKILL');
 if(!await waitForOwnedChildExit(child,CHILD_KILL_GRACE_MS))throw Error('Compatibility owned child exit is unconfirmed.');
}
class ClaimHeartbeat {
 private timer:ReturnType<typeof setInterval>|undefined;
 private renewal:Promise<void>|undefined;
 private error:Error|undefined;
 constructor(private readonly port:PgAcpMessageAdmissionPort,private readonly claim:CompatClaim,private readonly leaseMs:number){}
 start(transport:LocalCoreAcpTransport,session:AcpSessionState) {
  this.timer=setInterval(()=>{
   if(this.renewal||this.error)return;
   this.renewal=this.port.renewClaim(this.claim,this.leaseMs).catch(()=>{
    this.error=Error('Compatibility execution lease lost.');
    transport.closeSessionWithError(session,this.error);
   }).finally(()=>{this.renewal=undefined;});
  },Math.max(25,Math.floor(this.leaseMs/4)));
 }
 async stop(){if(this.timer){clearInterval(this.timer);this.timer=undefined;}await this.renewal;}
 assertValid(){if(this.error)throw this.error;}
}
async function bindOrLoadSession(port:PgAcpMessageAdmissionPort,claim:CompatClaim,binding:CompatRuntimeBinding,config:LocalCoreProjectConfig,transport:LocalCoreAcpTransport,session:AcpSessionState) {
 await transport.initializeSession(session);
 if(binding.sessionId) {
  if(!session.supportsLoad)throw Error('Runtime cannot load its stored compatibility session.');
  await transport.request(session,'session/load',{sessionId:binding.sessionId,cwd:config.workDir,mcpServers:[]});
  session.sessionId=binding.sessionId;
  return;
 }
 const created=await transport.request(session,'session/new',{cwd:config.workDir,mcpServers:[]}) as {sessionId?:string};
 if(typeof created?.sessionId!=='string'||!created.sessionId.trim())throw Error('Compatibility runtime did not return a session identity.');
 await port.bindNewRuntimeSession(claim,created.sessionId,session.supportsLoad,compatibilitySessionKey(binding,config));
 session.sessionId=created.sessionId;
}
/**
 * Actual ACP stdio transport + PG claim/final lifecycle for an isolated local,
 * text-only compatibility slice. The config must come from a trusted resolver,
 * not from a submission payload. This is NOT a sandbox or production selector.
 * Unhandled external effects stop the transport; uncertain outcomes are not resent.
 */
export class PgCompatibilityTransportDispatcher {
 private readonly leaseMs:number;
 constructor(private readonly port:PgAcpMessageAdmissionPort,options:{leaseMs?:number}={}) {
  this.leaseMs=options.leaseMs??30000;
  if(!Number.isInteger(this.leaseMs)||this.leaseMs<100||this.leaseMs>300000)throw Error('Invalid compatibility dispatch lease.');
 }
 async dispatch(id:string,resolvedConfig:LocalCoreProjectConfig) {
  // Bind to the resolved launch snapshot; caller-side mutations cannot alter this run.
  const config=structuredClone(resolvedConfig);
  const first=await this.port.inspectDispatch(id);
  if(first.submission.status!=='pending')return undefined;
  validateBoundary(first.submission,first.binding,config,first.content);
  const claim=await this.port.claimPending(id,this.leaseMs);
  if(!claim)return undefined;
  const response=new CompatibilityResponseBuffer();
  const transport=response.createTransport();
  const heartbeat=new ClaimHeartbeat(this.port,claim,this.leaseMs);
  let session:AcpSessionState|undefined;
  try {
   const {binding,content}=await this.port.claimedRuntimeBinding(claim);
   const prompt=validateBoundary(claim.submission,binding,config,content);
   session=transport.spawnSession({threadId:binding.threadId,bridgeSessionKey:binding.bridgeSessionKey,config,runtimeEnv:{}});
   heartbeat.start(transport,session);
   await bindOrLoadSession(this.port,claim,binding,config,transport,session);
   await this.port.renewClaim(claim,this.leaseMs);
   heartbeat.assertValid();
   if(session.closed)throw Error('Compatibility runtime no longer owns the claim.');
   response.prompting=true;
   const result=await transport.request(session,'session/prompt',{sessionId:session.sessionId,messageId:randomUUID(),prompt:[prompt]},300000) as {stopReason?:string};
   response.prompting=false;
   response.assertValid();
   // Once the terminal response arrives, stop the child before accepting a final.
   // A forbidden callback in the same transport chunk is recorded synchronously
   // even if its terminal JSON-RPC response already resolved the prompt promise.
   await stopOwnedChild(transport,session);
   if(result?.stopReason!=='end_turn'||!response.answer.trim())throw Error('Compatibility runtime did not produce a confirmed final answer.');
   await heartbeat.stop();
   heartbeat.assertValid();response.assertValid();
   return await this.port.finishSuccessful(claim,response.answer);
  }catch{
   // Once claimed, a child may already have performed an external effect.
   // Explicit expiry reconciliation is the only outcome transition on uncertainty.
   throw Error('Compatibility transport outcome unconfirmed; do not automatically resend.');
  }finally{
   response.prompting=false;
   // Preserve the lease while attempting cleanup, including on uncertain outcomes.
   if(session)await stopOwnedChild(transport,session).catch(()=>{});
   await heartbeat.stop();
  }
 }
}
