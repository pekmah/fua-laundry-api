import { describe,expect,it } from 'vitest';
import { previewDrain,stopAndDrain,VERIFIED_IMAGE,VERIFIED_ARTIFACT,type Container,type DockerControl,type PinnedTarget } from './docker-drain';
import { reviewedLaunch } from './docker-launch';
const target:PinnedTarget={id:'a'.repeat(64),image:VERIFIED_IMAGE,volume:'test_volume',graceSeconds:40};
function fixture(){
 const api:Container={id:target.id,image:target.image,running:true,exitCode:0,restart:'unless-stopped',drainTimeoutMs:25000,launchSafe:true,mounts:[{type:'volume',name:target.volume,source:'/volume/test',destination:'/data'}]};
 let others:Container[]=[];const calls:string[]=[];
 const driver:DockerControl={volumePath:()=>'/volume/test',artifactHash:()=>VERIFIED_ARTIFACT,pid1Command:()=>['bun','run','dist/index.js'],inventory:()=>[api,...others],holdRestart:()=>{calls.push('hold');api.restart='no'},stop:()=>{calls.push('stop');api.running=false;api.exitCode=0}};
 return {api,driver,calls,setOthers:(x:Container[])=>{others=x}};
}
describe('host-local Docker drain',()=>{
 it('defaults to an observational preview and requires explicit actuation',()=>{
  const f=fixture();const result=previewDrain(f.driver,target);expect(result.dryRun).toBe(true);expect(result.productionAuthorized).toBe(false);expect(f.calls).toEqual([]);expect(f.api.running).toBe(true);
 });
 it('holds restart before stopping and verifies exit, without claiming a complete fence',()=>{
  const f=fixture();const result=stopAndDrain(f.driver,target);expect(f.calls).toEqual(['hold','stop']);expect(result.containerStopped).toBe(true);expect(result.otherWritersFenced).toBe(false);expect(result.externalSendsDrained).toBe(false);expect(result.productionAuthorized).toBe(false);
 });
 it('refuses changed pins, insufficient grace and other volume users before changes',()=>{
  for(const mutation of ['image','grace','named','bind']){
   const f=fixture();let p=target;if(mutation==='image')f.api.image='sha256:'+'c'.repeat(64);if(mutation==='grace')p={...target,graceSeconds:30};
   if(mutation==='named'||mutation==='bind')f.setOthers([{...f.api,id:'d'.repeat(64),running:false,mounts:[mutation==='named'?{type:'volume',name:target.volume,source:'/volume/test',destination:'/data'}:{type:'bind',source:'/volume',destination:'/other'}]}]);
   expect(()=>stopAndDrain(f.driver,p)).toThrow();expect(f.calls).toEqual([]);
  }
 });
 it('fails closed on restart race, new mounts, forced exit and disconnect',()=>{
  for(const event of ['restart','new-user','forced','disconnect','replacement']){
   const f=fixture();const origHold=f.driver.holdRestart,origStop=f.driver.stop;
   f.driver.holdRestart=id=>{origHold(id);if(event==='restart')f.api.restart='always';if(event==='new-user')f.setOthers([{...f.api,id:'d'.repeat(64)}]);if(event==='replacement')f.api.id='d'.repeat(64);if(event==='disconnect')throw Error('daemon disconnected')};
   f.driver.stop=(id,t)=>{origStop(id,t);if(event==='forced')f.api.exitCode=137};
   expect(()=>stopAndDrain(f.driver,target)).toThrow();
   if(event!=='forced')expect(f.calls).toEqual(['hold']);else expect(f.calls).toEqual(['hold','stop']);
  }
 });
 it('refuses unreviewed artifact, runtime, and artifact changes during restart hold',()=>{
  for(const event of ['artifact','launch','changed-after-hold','mount','binary-mount','pid1']){
   const f=fixture();let p=target;
   if(event==='artifact')f.driver.artifactHash=()=>'0'.repeat(64);
   if(event==='launch')f.api.launchSafe=false;
   if(event==='mount')f.api.mounts.push({type:'bind',source:'/tmp/other',destination:'/app/dist'});
   if(event==='binary-mount')f.api.mounts.push({type:'bind',source:'/tmp/other',destination:'/usr/local/bin'});
   if(event==='pid1')f.driver.pid1Command=()=>['other-process'];
   if(event==='changed-after-hold'){const hold=f.driver.holdRestart;f.driver.holdRestart=id=>{hold(id);f.driver.artifactHash=()=>'0'.repeat(64)}}
   expect(()=>stopAndDrain(f.driver,p)).toThrow();expect(f.calls).toEqual(event==='changed-after-hold'?['hold']:[]);
  }
 });
 it('requires the exact reviewed launch and rejects unrecognized environment or overrides',()=>{
  const raw={Config:{Entrypoint:['/usr/local/bin/docker-entrypoint.sh'],Cmd:['bun','run','dist/index.js'],User:'bun',WorkingDir:'/app',StopSignal:'SIGTERM',Env:['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bun-node-fallback-bin','BUN_RUNTIME_TRANSPILER_CACHE_PATH=0','BUN_INSTALL_BIN=/usr/local/bin','NODE_ENV=production','PORT=9999','DATABASE_URL=file:/data/fua.db']},HostConfig:{ReadonlyRootfs:true,Privileged:false,Init:false,PidMode:'',CapAdd:null}};
  expect(reviewedLaunch(raw)).toBe(true);
  expect(reviewedLaunch({...raw,Config:{...raw.Config,Env:[...raw.Config.Env,'NODE_OPTIONS=--require=/data/evil']}})).toBe(false);
  expect(reviewedLaunch({...raw,Config:{...raw.Config,Cmd:['sleep','10']}})).toBe(false);
  expect(reviewedLaunch({...raw,HostConfig:{...raw.HostConfig,ReadonlyRootfs:false}})).toBe(false);
  expect(reviewedLaunch({...raw,HostConfig:{...raw.HostConfig,Init:true}})).toBe(false);
 });
});
