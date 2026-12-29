// Export progress messages that start with "Warning:" (album gain skipped, ReplayGain tags
// incomplete, album description unavailable) are replaced by the next message within moments.
// Each one is shown as a sticky warning toast once per export job: live, from the job's own
// `warnings` list on completion (WebSocket and polling), and for a recording that is not open.
const fs=require('fs'), assert=require('assert'), path=require('path');
const src=fs.readFileSync(path.join(__dirname,'..','..','backend','static','app.js'),'utf8');
global.document={addEventListener(){},getElementById(){return null;}}; global.window=global; global.WaveSurfer={};
const vinylApp=new Function(src+';return vinylApp;')();

const mk=()=>{ const a=vinylApp(); a.toasts_=[]; a.notify=(m,o)=>{a.toasts_.push({m,o});};
  a.currentFileId='f'; a.currentFile={};
  a.uploadedFiles=[{id:'f',filename:'Side A.wav',status:'processing'},{id:'g',filename:'Side B.wav',status:'processing'}]; return a; };
const progress=(a,message,fileId='f')=>a.handleWebSocketMessage({type:'progress',file_id:fileId,progress:0.5,message});
const complete=(a,warnings,fileId='f')=>a.handleWebSocketMessage({type:'complete',file_id:fileId,tracks:['A1.flac'],warnings});
const ALBUM='Warning: could not measure album loudness - album gain skipped';
const REPLAY='Warning: ReplayGain album tags skipped (album loudness could not be measured)';

let finished=false;
process.on('exit',()=>{ if(!finished){ console.error('progress warnings test did not finish'); process.exitCode=1; } });
const quiet=console.log; console.log=()=>{};

(async()=>{
  // a warning toasts once, sticky (warning type); a normal message does not; repeats do not toast again
  { const a=mk();
    progress(a,'Processing track 1/3...');
    assert.strictEqual(a.toasts_.length,0);
    progress(a,ALBUM);
    assert.strictEqual(a.toasts_.length,1); assert.strictEqual(a.toasts_[0].o.type,'warning');
    assert.ok(/album gain skipped/.test(a.toasts_[0].m) && !a.toasts_[0].m.startsWith('Warning:'));
    progress(a,ALBUM); a.surfaceProgressWarning('f',ALBUM);
    assert.strictEqual(a.toasts_.length,1);
    progress(a,'Warning: ReplayGain track tags missing for 1 of 6 files');
    assert.strictEqual(a.toasts_.length,2);
  }
  // a warning that later messages replaced still toasts from the completion (WebSocket)
  { const a=mk();
    progress(a,'Processing track 1/3...'); progress(a,'Complete!');   // the warning was never seen live
    complete(a,[ALBUM,REPLAY]);
    assert.strictEqual(a.toasts_.length,2);
    complete(a,[ALBUM,REPLAY]);   // idempotent
    assert.strictEqual(a.toasts_.length,2);
  }
  // live toast then the completion list: no duplicate
  { const a=mk(); progress(a,ALBUM); complete(a,[ALBUM]); assert.strictEqual(a.toasts_.length,1); }
  // a warning for a recording that is not open toasts, naming it; the open one's progress is untouched
  { const a=mk();
    progress(a,'Processing track 2/6...');
    progress(a,REPLAY,'g');
    assert.strictEqual(a.toasts_.length,1);
    assert.ok(a.toasts_[0].m.startsWith('Side B.wav: ReplayGain album tags skipped'),a.toasts_[0].m);
    assert.strictEqual(a.processingMessage,'Processing track 2/6...','another file does not overwrite the open file\'s message');
    complete(a,[REPLAY],'g');   // from the job's list too, still once
    assert.strictEqual(a.toasts_.length,1);
    // the open file's own warning carries no file name
    progress(a,ALBUM); assert.ok(a.toasts_[1].m.startsWith('could not measure'),a.toasts_[1].m);
    // the same message for two recordings is two warnings
    progress(a,ALBUM,'g'); assert.strictEqual(a.toasts_.length,3);
  }
  // polling: the warning was overwritten before any poll saw it, the job's list still delivers it
  { const a=mk(); a.isProcessing=true;
    let reply={status:'processing',file_id:'f',progress:0.9,message:'Processing track 3/3...',warnings:[]};
    global.fetch=async()=>({ok:true,json:async()=>reply});
    a.startProcessPolling('f');
    await new Promise(r=>setTimeout(r,1700));
    assert.strictEqual(a.toasts_.length,0);
    reply={status:'processing',file_id:'f',progress:0.95,message:'Measuring loudness...',warnings:[REPLAY]};
    await new Promise(r=>setTimeout(r,1600));
    assert.strictEqual(a.toasts_.length,1);
    reply={status:'complete',file_id:'f',progress:1,message:'Complete!',tracks:['A1.flac'],warnings:[REPLAY,ALBUM]};
    await new Promise(r=>setTimeout(r,1600));
    a.stopProcessPolling();
    assert.strictEqual(a.toasts_.length,2,'only the new warning toasts');
  }
  // a new export job of the same recording toasts the same warning again
  { const a=mk();
    a.selectedRelease={id:5,tracks:[{position:'A1'}]}; a.customMapping=[0];
    a.detectedTracks=[{number:1,start:0,end:100,duration:100,ignored:false}];
    a.uploadedFiles=[{id:'f',filename:'Side A.wav',status:'ready'}];
    global.fetch=async()=>({ok:true,json:async()=>({job_id:'f'})});
    await a.processFile(); clearInterval(a.processPollTimer);
    progress(a,ALBUM); progress(a,ALBUM); assert.strictEqual(a.toasts_.length,1);
    a.isProcessing=false; a.uploadedFiles[0].status='ready';
    await a.processFile(); clearInterval(a.processPollTimer);
    progress(a,ALBUM); assert.strictEqual(a.toasts_.length,2);
  }
  // runs are told apart by run_id: a tab that did not start the second run still toasts its warning
  { const a=mk();
    const live=(runId,fileId='g')=>a.handleWebSocketMessage({type:'progress',file_id:fileId,run_id:runId,filename:'Side B.wav',progress:0.5,message:REPLAY});
    live('run-1'); live('run-1'); a.handleWebSocketMessage({type:'complete',file_id:'g',run_id:'run-1',warnings:[REPLAY],tracks:[]});
    assert.strictEqual(a.toasts_.length,1,'the same run: once');
    live('run-2'); live('run-2');
    assert.strictEqual(a.toasts_.length,2,'a later run repeating the text toasts again');
    a.handleWebSocketMessage({type:'complete',file_id:'g',run_id:'run-2',warnings:[REPLAY],tracks:[]});
    assert.strictEqual(a.toasts_.length,2);
  }
  // a failed export reports its warnings too (WebSocket error broadcast); a detection error does not
  { const a=mk();
    a.handleWebSocketMessage({type:'error',file_id:'f',run_id:'r',message:'Processing failed: boom',recoverable:false,warnings:[REPLAY]});
    assert.strictEqual(a.toasts_.filter(t=>t.o.type==='warning').length,1);
    assert.ok(a.toasts_.some(t=>t.o.type==='error'));
    const before=a.toasts_.length;
    a.handleWebSocketMessage({type:'error',file_id:'f',message:'detection failed',recoverable:true,warnings:[ALBUM]});
    assert.strictEqual(a.toasts_.length,before);
    // the polling fallback reports an error job's warnings as well
    const b=mk(); b.isProcessing=true;
    global.fetch=async()=>({ok:true,json:async()=>({status:'error',file_id:'f',run_id:'r',error:'boom',warnings:[ALBUM]})});
    b.startProcessPolling('f'); await new Promise(r=>setTimeout(r,1700)); b.stopProcessPolling();
    assert.ok(b.toasts_.some(t=>t.o.type==='warning'&&/album gain skipped/.test(t.m)));
  }
  // a recording this tab does not list is named from the job's own filename
  { const a=mk();
    a.handleWebSocketMessage({type:'complete',file_id:'zzz',run_id:'r',filename:'Other tab.wav',warnings:[ALBUM],tracks:[]});
    assert.ok(a.toasts_[0].m.startsWith('Other tab.wav: '),a.toasts_[0].m);
  }
  // a removed file's dedupe record goes with it
  { const a=mk();
    a.handleWebSocketMessage({type:'progress',file_id:'g',run_id:'r',message:ALBUM});
    assert.ok(a._progressWarnings.g);
    global.fetch=async()=>({ok:true,status:200,json:async()=>({})});
    a.pendingRemovals={g:{file:a.uploadedFiles[1],order:['f','g'],committed:false,toastId:null}};
    await a.commitRemoval('g');
    assert.strictEqual(a._progressWarnings.g,undefined);
  }
  finished=true;
  console.log=quiet;
  console.log('progress warnings ok');
})().catch(error=>{console.log=quiet;console.error(error);process.exit(1);});
