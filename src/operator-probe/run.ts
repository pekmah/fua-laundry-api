/** Single-use probe state machine. The caller must durably acknowledge each intent. */
export type ProbeRow = { id:string; actorId:number; objectKey:string; requestHash:string; sha256:string; sizeBytes:number; state:string };
export type ProbeContext = { actorId:number; id:string; requestHash:string; sha256:string; sizeBytes:number };
export type ProbeIO = {
 journal:(record:Record<string,unknown>)=>Promise<void>;
 stage:()=>Promise<void>;
 read:()=>Promise<ProbeRow|null>;
 reserve:(row:ProbeRow)=>Promise<boolean>;
 remove:(row:ProbeRow)=>Promise<void>;
 absent:(row:ProbeRow)=>Promise<boolean>;
 tombstone:(row:ProbeRow)=>Promise<boolean>;
};
export async function runProbe(context:ProbeContext, io:ProbeIO) {
 const same=(r:ProbeRow|null):r is ProbeRow => !!r && r.id===context.id && r.actorId===context.actorId && r.requestHash===context.requestHash && r.sha256===context.sha256 && r.sizeBytes===context.sizeBytes && /^private-uploads\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(r.objectKey);
 // A recorded intent without completion always requires human reconciliation.
 await io.journal({event:'stage-intent',...context});
 await io.stage();
 const row=await io.read();
 if(!same(row)||row.state!=='ready')throw Error('stage-unconfirmed');
 const recorded={id:row.id,actorId:row.actorId,objectKey:row.objectKey,requestHash:row.requestHash,sha256:row.sha256,sizeBytes:row.sizeBytes,state:row.state};
 await io.journal({event:'stage-confirmed',...recorded});
 await io.journal({event:'reserve-intent',...recorded});
 if(!await io.reserve(row))throw Error('reservation-unconfirmed');
 const reserved={...recorded,state:'deleting'};
 await io.journal({event:'reserved',...reserved});
 await io.journal({event:'delete-intent',...reserved});
 await io.remove(row);
 if(!await io.absent(row))throw Error('delete-unconfirmed');
 await io.journal({event:'delete-confirmed',...reserved});
 await io.journal({event:'tombstone-intent',...reserved});
 if(!await io.tombstone(row))throw Error('tombstone-unconfirmed');
 await io.journal({event:'complete',id:row.id});
}
