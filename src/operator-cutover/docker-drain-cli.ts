/** Host-local operator command. Default is dry run; never used by API startup. */
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { previewDrain, type Container, type DockerControl } from './docker-drain';
import { reviewedLaunch } from './docker-launch';

const docker='/usr/bin/docker',socket='/var/run/docker.sock';
function command(args:string[],timeout=20000) {
 return execFileSync(docker,['--host',`unix://${socket}`,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout,env:{PATH:'/usr/bin:/bin'},maxBuffer:16*1024*1024});
}
const control:DockerControl={
 volumePath(name){const rows=JSON.parse(command(['volume','inspect',name]));if(!Array.isArray(rows)||rows.length!==1||rows[0].Name!==name||typeof rows[0].Mountpoint!=='string')throw new Error('Volume unavailable');return rows[0].Mountpoint},
 artifactHash(id){return command(['exec','--user','bun',id,'/usr/local/bin/bun','-e','import {createHash} from "node:crypto";console.log(createHash("sha256").update(Buffer.from(await Bun.file("/app/dist/index.js").arrayBuffer())).digest("hex"))']).trim()},
 pid1Command(id){const value=JSON.parse(command(['exec','--user','bun',id,'/usr/local/bin/bun','-e','console.log(JSON.stringify((await Bun.file("/proc/1/cmdline").text()).split("\\0").filter(Boolean)))']));if(!Array.isArray(value)||value.some(x=>typeof x!=='string'))throw new Error('Invalid process identity');return value},
 inventory(){
  const ids=command(['ps','--all','--quiet','--no-trunc']).trim().split(/\s+/).filter(Boolean);
  if(ids.length===0)return [];
  if(ids.some(id=>!/^[a-f0-9]{64}$/.test(id))||new Set(ids).size!==ids.length)throw new Error('Invalid inventory');
  const rows=JSON.parse(command(['inspect',...ids]));if(!Array.isArray(rows)||rows.length!==ids.length)throw new Error('Incomplete inventory');
  return rows.map((r:any):Container=>{
   if(!Array.isArray(r.Mounts)||(r.Config?.Env!==null&&!Array.isArray(r.Config?.Env)))throw new Error('Invalid container');
   const values=(r.Config.Env??[]).filter((x:unknown)=>typeof x==='string'&&x.startsWith('SHUTDOWN_DRAIN_TIMEOUT_MS='));
   const timeout=values.length===1&&/^SHUTDOWN_DRAIN_TIMEOUT_MS=[0-9]+$/.test(values[0])?Number(values[0].split('=')[1]):null;
   return {id:r.Id,image:r.Image,running:r.State?.Running===true,exitCode:r.State?.ExitCode,restart:r.HostConfig?.RestartPolicy?.Name,mounts:r.Mounts.map((m:any)=>({type:m.Type,name:m.Name,source:m.Source,destination:m.Destination})),drainTimeoutMs:timeout,launchSafe:reviewedLaunch(r)};
  });
 },
 holdRestart(){throw new Error('Execution disabled pending verified cutover protocol')},
 stop(){throw new Error('Execution disabled pending verified cutover protocol')},
};
try {
 const [id,image,volume,rawGrace,...flags]=process.argv.slice(2);
 if(flags.length||!rawGrace||!/^\d+$/.test(rawGrace))throw new Error('Invalid arguments');
 if(!lstatSync(socket).isSocket())throw new Error('Docker socket unavailable');
 const target={id,image,volume,graceSeconds:Number(rawGrace)};
 const result=previewDrain(control,target);
 console.log(JSON.stringify(result));
}catch{console.error('Docker drain refused or incomplete. Inspect container state before recovery; no cutover is authorized.');process.exitCode=1;}
