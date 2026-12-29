// Hum removal: the panel toggle + 50/60 Hz choice (saved at once, mirrored into Settings, sent with each
// export), the hum detector's suggestion and when it is asked for, the caution note and the markup.
const fs=require('fs'), assert=require('assert'), path=require('path');
const root=path.join(__dirname,'..','..','backend','static');
const src=fs.readFileSync(path.join(root,'app.js'),'utf8');
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
global.document={addEventListener(){},getElementById(){return null;}}; global.window=global; global.WaveSurfer={};
const vinylApp=new Function(src+';return vinylApp;')();

// Fake backend: applies PUT /api/config like the real one and answers GET /api/hum/<id> with `humBody`
// ('error' = HTTP 500). `puts` / `gets` record what the page asked for.
function fakeServer(initial={}, humBody=null){
  const state={rumble_filter:false,declick:'off',hum_filter:false,hum_freq:60,...initial};
  const puts=[], gets=[];
  global.fetch=async(url,opt={})=>{
    if(opt.method==='PUT'){ const b=JSON.parse(opt.body); puts.push(b); Object.assign(state,b); return {ok:true,json:async()=>({...state})}; }
    gets.push(url);
    if(String(url).startsWith('/api/hum/')){
      if(humBody==='error') return {ok:false,status:500,json:async()=>({})};
      return {ok:true,json:async()=>humBody};
    }
    if(String(url).startsWith('/api/scan/')) return {ok:true,json:async()=>({ready:true,music_start:1,music_end:100})};
    return {ok:true,json:async()=>({...state})};
  };
  return {state,puts,gets,humGets:()=>gets.filter(u=>String(u).startsWith('/api/hum/'))};
}
const tick=()=>new Promise(r=>setImmediate(r));
const mk=()=>{ const a=vinylApp(); a.notify=()=>{}; a.currentFileId='f'; a.currentFile={}; return a; };

// An async test left awaiting a fetch that never answers would exit 0 without reaching its asserts.
let finished=false;
process.on('exit',()=>{ if(!finished){ console.error('hum test did not finish'); process.exitCode=1; } });

(async()=>{
  // ---- defaults: off, 60 Hz ----
  { const a=mk();
    assert.strictEqual(a.humFilter,false); assert.strictEqual(a.humFreq,60);
    assert.strictEqual(a.config.hum_filter,false); assert.strictEqual(a.config.hum_freq,60);
    assert.strictEqual(a.humSuggestion(),null);
  }
  // ---- each control persists immediately, as a single field ----
  { const srv=fakeServer(); const a=mk();
    a.toggleHum(); await tick();
    assert.strictEqual(a.humFilter,true); assert.deepStrictEqual(srv.puts.pop(),{hum_filter:true});
    assert.strictEqual(a.config.hum_filter,true,'config mirror updated from the response');
    a.setHumFreq(50); await tick();
    assert.strictEqual(a.humFreq,50); assert.deepStrictEqual(srv.puts.pop(),{hum_freq:50}); assert.strictEqual(a.config.hum_freq,50);
    a.setHumFreq('50'); await tick(); assert.strictEqual(srv.puts.length,0,'same frequency does not save');
    a.setHumFreq(55); await tick(); assert.strictEqual(a.humFreq,60,'an unknown frequency reads as 60');
    assert.deepStrictEqual(srv.puts.pop(),{hum_freq:60});
    a.toggleHum(); await tick();
    assert.strictEqual(a.humFilter,false); assert.deepStrictEqual(srv.puts.pop(),{hum_filter:false});
    assert.strictEqual(a.humFreq,60,'the frequency is kept while off');
    // the rumble / declick mirror still works beside it
    a.toggleRumble(); await tick(); assert.strictEqual(a.config.rumble_filter,true); assert.strictEqual(a.config.hum_filter,false);
  }
  // ---- a failed save keeps the panel's choice and mirrors it into Settings ----
  { fakeServer(); const a=mk(); const warnings=[]; a.notify=(m,o)=>warnings.push(o&&o.type); console.error=()=>{};
    global.fetch=async()=>({ok:false,status:500,json:async()=>({})});
    a.toggleHum(); a.setHumFreq(50); await tick(); await tick();
    assert.strictEqual(a.humFilter,true); assert.strictEqual(a.humFreq,50);
    assert.strictEqual(a.config.hum_filter,true); assert.strictEqual(a.config.hum_freq,50,'Settings shows what the panel shows');
    assert.ok(warnings.includes('warning'));
  }
  // ---- loadConfig fills the panel; junk reads as off / 60; an older server leaves it off ----
  { fakeServer({hum_filter:true,hum_freq:50}); const a=mk(); await a.loadConfig();
    assert.strictEqual(a.humFilter,true); assert.strictEqual(a.humFreq,50);
    fakeServer({hum_freq:55}); await a.loadConfig(); assert.strictEqual(a.humFreq,60);
    global.fetch=async()=>({ok:true,json:async()=>({rumble_filter:true})}); await a.loadConfig();
    assert.strictEqual(a.humFilter,false); assert.strictEqual(a.humFreq,60);
  }
  // ---- Settings modal <-> panel ----
  { const srv=fakeServer(); const a=mk(); await a.loadConfig();
    a.toggleHum(); a.setHumFreq(50); await tick();
    assert.strictEqual(a.config.hum_filter,true); assert.strictEqual(a.config.hum_freq,50);
    a.openSettings(); a.config.hum_filter=false; a.config.hum_freq=60;
    a.closeSettings();      // Cancel restores what was saved
    assert.strictEqual(a.config.hum_filter,true); assert.strictEqual(a.config.hum_freq,50);
    a.config.hum_filter=false; a.config.hum_freq=60; srv.puts.length=0; await a.saveConfig();
    assert.strictEqual(srv.puts[0].hum_filter,false); assert.strictEqual(srv.puts[0].hum_freq,60);
    assert.strictEqual(a.humFilter,false); assert.strictEqual(a.humFreq,60,'a saved Settings change reaches the panel');
  }
  // ---- hum detection + suggestion ----
  { const humBody={detected:60,level_dbfs:-48.3,prominence_db:31.2,harmonics:[60,120,180],analyzed_s:12.5};
    const srv=fakeServer({}, humBody); const a=mk();
    assert.strictEqual(a.humSuggestion(),null,'nothing known yet');
    await a.fetchHum('f');
    assert.deepStrictEqual(srv.humGets(),['/api/hum/f']);
    assert.strictEqual(a.humInfo.f.status,'done'); assert.strictEqual(a.humInfo.f.detected,60);
    await a.fetchHum('f'); assert.strictEqual(srv.humGets().length,1,'cached per file');
    let s=a.humSuggestion();
    assert.strictEqual(s.text,'Hum detected at 60 Hz (−48 dBFS)'); assert.strictEqual(s.action,'Turn on'); assert.strictEqual(s.kind,'on');
    a.humFreq=50; a.applyHumSuggestion(); await tick();
    assert.strictEqual(a.humFilter,true); assert.strictEqual(a.humFreq,60);
    assert.deepStrictEqual(srv.puts.pop(),{hum_filter:true,hum_freq:60}); assert.strictEqual(a.config.hum_freq,60);
    assert.strictEqual(a.humSuggestion(),null,'on at the right frequency: nothing to suggest');
    a.humFreq=50; s=a.humSuggestion();
    assert.strictEqual(s.kind,'switch'); assert.strictEqual(s.text,'Hum detected at 60 Hz, not 50 Hz'); assert.strictEqual(s.action,'Switch to 60 Hz');
    a.applyHumSuggestion(); await tick();
    assert.strictEqual(a.humFreq,60); assert.deepStrictEqual(srv.puts.pop(),{hum_filter:true,hum_freq:60});
    a.currentFileId='g'; assert.strictEqual(a.humSuggestion(),null,'the hint follows the open recording');
  }
  { fakeServer({}, {detected:50,level_dbfs:-61.6,harmonics:[50,100]}); let a=mk(); await a.fetchHum('f');
    assert.strictEqual(a.humSuggestion().text,'Hum detected at 50 Hz (−62 dBFS)');
    fakeServer({}, {detected:null,level_dbfs:null,prominence_db:null,harmonics:[]}); a=mk(); await a.fetchHum('f');
    assert.strictEqual(a.humInfo.f.status,'done'); assert.strictEqual(a.humSuggestion(),null);
    fakeServer({}, {detected:60,level_dbfs:null,harmonics:[60]}); a=mk(); await a.fetchHum('f');
    assert.strictEqual(a.humSuggestion().text,'Hum detected at 60 Hz');
    const srv=fakeServer({}, 'error'); console.warn=()=>{}; a=mk(); await a.fetchHum('f');
    assert.strictEqual(a.humInfo.f.status,'error'); assert.strictEqual(a.humSuggestion(),null);
    await a.fetchHum('f'); assert.strictEqual(srv.humGets().length,2,'retried after an error');
    a.humInfo={f:{status:'loading'}}; assert.strictEqual(a.humSuggestion(),null);
  }
  // ---- hum is looked for when the scan finishes, or when a file whose scan is done is selected ----
  { const humBody={detected:60,level_dbfs:-50,harmonics:[60,120]};
    const srv=fakeServer({}, humBody); const a=mk();
    a.uploadedFiles=[{id:'f',filename:'a.wav',status:'uploaded'}];
    const log=console.log; console.log=()=>{};
    a.handleWebSocketMessage({type:'scan_complete',file_id:'f',music_start:1,music_end:100,music_duration:99});
    await tick(); await tick(); console.log=log;
    assert.strictEqual(a.humInfo.f && a.humInfo.f.status,'done');
    assert.strictEqual(a.uploadedFiles[0].musicDuration,99);
  }
  { const srv=fakeServer({}, {detected:null,harmonics:[]}); const a=mk();
    a.searchDiscogs=async()=>{}; a.initWaveform=async()=>{}; a.destroyWaveform=()=>{};
    a.uploadedFiles=[{id:'g',filename:'b.wav',status:'uploaded',musicDuration:90},{id:'h',filename:'c.wav',status:'uploaded'}];
    a.selectFile('g'); await tick();
    assert.ok(srv.gets.includes('/api/hum/g'),'scan already known: ask for hum now');
    a.selectFile('h'); await tick(); await tick();
    assert.ok(srv.gets.includes('/api/scan/h') && srv.gets.includes('/api/hum/h'),'scan unknown: fetchScan finds it ready, then hum');
  }
  // ---- the export request carries the choice ----
  { fakeServer(); const a=mk(); a.humFilter=true; a.humFreq=50;
    a.selectedRelease={id:5,tracks:[{position:'A1'}]}; a.customMapping=[0];
    a.detectedTracks=[{number:1,start:0,end:100,duration:100,ignored:false}];
    a.uploadedFiles=[{id:'f',status:'ready'}];
    let body;
    global.fetch=async(url,opt)=>{ if(opt&&opt.method==='POST') body=JSON.parse(opt.body); return {ok:true,json:async()=>({job_id:'f'})}; };
    await a.processFile();
    clearInterval(a.processPollTimer);
    assert.strictEqual(body.hum_filter,true); assert.strictEqual(body.hum_freq,50);
  }
  // ---- caution note: frequencies follow 50 / 60 ----
  { const a=mk();
    assert.strictEqual(a.humNoteFreqs(60),'60, 120 … 360 Hz'); assert.strictEqual(a.humNoteFreqs(50),'50, 100 … 300 Hz');
    assert.strictEqual(a.humNoteFreqs('50'),'50, 100 … 300 Hz'); assert.strictEqual(a.humNoteFreqs(55),'60, 120 … 360 Hz','unknown reads as 60');
  }
  // ---- markup ----
  { const panel=html.indexOf('data-testid="audio-panel"'), hum=html.indexOf('data-testid="hum-control"'),
          declick=html.indexOf('id="declick-label"');
    assert.ok(panel>0 && hum>panel && declick>hum, 'the hum control lives in the panel, between rumble and clicks');
    assert.ok(html.includes('toggleHum()') && html.includes('setHumFreq(mainsHz)'));
    assert.ok(/:aria-pressed="humFilter"/.test(html) && /:aria-pressed="humFreq === mainsHz"/.test(html), 'pressed state exposed');
    assert.ok(/x-show="humFilter"[^>]*aria-label="Mains frequency"/.test(html), 'the frequency choice only shows while hum removal is on');
    assert.ok(html.includes('humSuggestion()') && html.includes('applyHumSuggestion()'));
    assert.ok(html.includes('x-model="config.hum_filter"') && html.includes('x-model.number="config.hum_freq"'));
    const note=html.indexOf('data-testid="hum-caution"');
    assert.ok(note>hum && html.includes('humNoteFreqs(humFreq)') && html.includes('humNoteFreqs(config.hum_freq)'));
    // both new buttons keep a visible keyboard focus ring
    assert.ok(/\.panel-link:focus-visible\s*\{\s*outline:/.test(html));
    assert.ok(/class="panel-link /.test(html) && /class="panel-toggle [^"]*"[^>]*\n?[^>]*:style="humFilter/.test(html)||html.includes('panel-toggle'));
  }
  finished=true;
  console.log('hum ok');
})();
