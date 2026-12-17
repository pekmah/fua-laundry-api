/** Host-local Docker API process drain. NOT a distributed fence or cutover authorization.
 * A privileged host user can start writers, mutate files or bypass Docker at any time.
 */
export const VERIFIED_IMAGE='sha256:2e25613e989c6ee5c6aa544a8bd221109be47bab4cca389e2dccb67ad5132648';
import { posix } from 'node:path';
export const VERIFIED_ARTIFACT='bac512f01d014e703ab678a3c1b9fceea788aa849cf2abfe0742aba420eceb0f';
export type Container = {id:string;image:string;running:boolean;exitCode:number;restart:string;mounts:{type:string;name?:string;source:string;destination:string}[];drainTimeoutMs:number|null;launchSafe:boolean};
export type DockerControl = {inventory:()=>Container[];volumePath:(name:string)=>string;artifactHash:(id:string)=>string;pid1Command:(id:string)=>string[];holdRestart:(id:string)=>void;stop:(id:string,seconds:number)=>void};
export type PinnedTarget = {id:string;image:string;volume:string;graceSeconds:number};

function valid(p:PinnedTarget) {
 if(!/^[a-f0-9]{64}$/.test(p.id)||p.image!==VERIFIED_IMAGE||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(p.volume)||!Number.isSafeInteger(p.graceSeconds)||p.graceSeconds<15||p.graceSeconds>180)throw new Error('Invalid pinned target');
}
function overlaps(a:string,b:string) {return a==='/'||b==='/'||a===b||a.startsWith(b+'/')||b.startsWith(a+'/')}
function attest(control:DockerControl,id:string) {
 if(control.artifactHash(id)!==VERIFIED_ARTIFACT)throw new Error('Runtime artifact changed');
 const cmd=control.pid1Command(id);
 if(![JSON.stringify(['bun','run','dist/index.js']),JSON.stringify(['/usr/local/bin/bun','run','dist/index.js'])].includes(JSON.stringify(cmd)))throw new Error('PID 1 command differs');
}
function check(control:DockerControl,p:PinnedTarget, expected:'running'|'held'|'stopped') {
 const volumePath=control.volumePath(p.volume);
 if(!volumePath.startsWith('/')||volumePath==='/'||posix.normalize(volumePath)!==volumePath)throw new Error('Invalid volume source');
 const all=control.inventory(),matching=all.filter(c=>c.id===p.id);
 if(matching.length!==1)throw new Error('Pinned container unavailable');
 const c=matching[0];if(c.image!==p.image)throw new Error('Pinned image changed');
 if(!c.launchSafe||c.mounts.length!==1||c.mounts.some(m=>typeof m.destination!=='string'||!m.destination.startsWith('/')||posix.normalize(m.destination)!==m.destination||overlaps(m.destination,'/app')))throw new Error('Runtime launch differs from reviewed image');
 if(all.some(x=>x.mounts.some(m=>!['volume','bind','tmpfs'].includes(m.type)||(['volume','bind'].includes(m.type)&&(typeof m.source!=='string'||!m.source.startsWith('/')||posix.normalize(m.source)!==m.source)))))throw new Error('Invalid mount source');
 const uses=all.filter(x=>x.mounts.some(m=>['volume','bind'].includes(m.type)&&((m.type==='volume'&&m.name===p.volume)||overlaps(m.source,volumePath))));
 if(uses.length!==1||uses[0].id!==p.id)throw new Error('Unknown container may access volume');
 if(c.mounts.filter(m=>m.type==='volume'&&m.name===p.volume&&m.source===volumePath&&m.destination==='/data').length!==1)throw new Error('Volume mount differs');
 if(c.drainTimeoutMs===null||!Number.isSafeInteger(c.drainTimeoutMs)||c.drainTimeoutMs<1000||c.drainTimeoutMs>120000||p.graceSeconds<Math.ceil(c.drainTimeoutMs/1000)+10)throw new Error('Drain timeout or grace invalid');
 if(expected==='running'&&(!c.running||c.restart!=='unless-stopped'))throw new Error('Unexpected initial container state');
 if(expected==='held'&&(!c.running||c.restart!=='no'))throw new Error('Restart hold not observed');
 if(expected==='stopped'&&(c.running||c.restart!=='no'||c.exitCode!==0))throw new Error('Clean stop not observed');
 return c;
}
export function previewDrain(control:DockerControl,p:PinnedTarget) {
 valid(p);check(control,p,'running');attest(control,p.id);check(control,p,'running');return {dryRun:true,containerStopped:false,otherWritersFenced:false,externalSendsDrained:false,productionAuthorized:false};
}
/** A failed or interrupted operation never automatically restarts the container.
 * Inspect actual state and perform an independently reviewed recovery. */
export function stopAndDrain(control:DockerControl,p:PinnedTarget) {
 valid(p);check(control,p,'running');attest(control,p.id);check(control,p,'running');
 control.holdRestart(p.id);check(control,p,'held');attest(control,p.id);check(control,p,'held');
 control.stop(p.id,p.graceSeconds);check(control,p,'stopped');
 return {dryRun:false,containerStopped:true,exitCode:0,restartHeld:true,otherWritersFenced:false,externalSendsDrained:false,productionAuthorized:false};
}
