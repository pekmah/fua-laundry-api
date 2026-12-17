/** Validate immutable, security-relevant launch settings without exposing env values. */
const appKeys=new Set(['PORT','LOG_LEVEL','DATABASE_URL','AUTH_SECRET','SIGNUP_KEY','FUA_PANEL_RATE_LIMIT_SECRET','DATABASE_AUTH_TOKEN','CUTOVER_MAINTENANCE_MODE','SHUTDOWN_DRAIN_TIMEOUT_MS','PRIVATE_MEDIA_ENABLED','PRIVATE_IMAGE_DELIVERY_ENABLED','R2_ACCOUNT_ID','R2_BUCKET','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_CANARY_KEY','R2_CANARY_SHA256','R2_CANARY_BYTES','ORDER_PREFIX','OPENWA_BASE_URL','OPENWA_SESSION_ID','OPENWA_API_KEY','TRACKING_BASE_URL','SMTP_HOST','SMTP_PORT','SMTP_USER','SMTP_PASSWORD','SMTP_FROM']);
const base:Record<string,string>={PATH:'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bun-node-fallback-bin',BUN_RUNTIME_TRANSPILER_CACHE_PATH:'0',BUN_INSTALL_BIN:'/usr/local/bin',NODE_ENV:'production'};
export function reviewedLaunch(raw:any):boolean {
 const c=raw?.Config,h=raw?.HostConfig;
 if(!c||!h||!Array.isArray(c.Env)||!Array.isArray(c.Entrypoint)||!Array.isArray(c.Cmd))return false;
 if(JSON.stringify(c.Entrypoint)!==JSON.stringify(['/usr/local/bin/docker-entrypoint.sh'])||JSON.stringify(c.Cmd)!==JSON.stringify(['bun','run','dist/index.js'])||c.User!=='bun'||c.WorkingDir!=='/app'||h.ReadonlyRootfs!==true||h.Privileged!==false||!(h.Init===null||h.Init===false||h.Init===undefined)||!['','private'].includes(h.PidMode??'')||!(h.CapAdd===null||Array.isArray(h.CapAdd)&&h.CapAdd.length===0)||![null,undefined,'','SIGTERM'].includes(c.StopSignal))return false;
 const env=new Map<string,string>();
 for(const line of c.Env){if(typeof line!=='string'||!line.includes('='))return false;const pos=line.indexOf('='),key=line.slice(0,pos),value=line.slice(pos+1);if(env.has(key)||(!(key in base)&&!appKeys.has(key)))return false;env.set(key,value)}
 if(Object.entries(base).some(([k,v])=>env.get(k)!==v))return false;
 if(env.get('DATABASE_URL')!=='file:/data/fua.db'||env.get('PORT')!=='9999')return false;
 return true;
}
