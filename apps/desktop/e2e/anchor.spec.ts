import { test, expect, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const fitCases = JSON.parse(fs.readFileSync(new URL('../../../tests/e2e/fixtures/fit.json', import.meta.url), 'utf8'));
const fitVerdicts = JSON.parse(fs.readFileSync(new URL('../../../tests/e2e/fixtures/fit-verdicts.json', import.meta.url), 'utf8'));
const fullCatalog = JSON.parse(fs.readFileSync(new URL('../../../crates/anchor-core/profiles/models.json', import.meta.url), 'utf8'));
const catalog = fullCatalog.slice(0, 3);
const mlxCatalog = JSON.parse(fs.readFileSync(new URL('../../../workers/mlx/models.json', import.meta.url), 'utf8'));
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({page}) => { const errors: string[] = []; pageErrors.set(page, errors); page.on('pageerror', error => errors.push(error.stack ?? error.message)); });
test.afterEach(({page}) => { expect(pageErrors.get(page) ?? [], 'uncaught renderer errors').toEqual([]); });

// Browser-side Tauri transport double: the real React app and real Channel reducer
// run unchanged. Backend HTTP/SQLite behavior is checked by cargo tests separately.
async function boot(page: Page, options: {longChat?: boolean; availableUpdate?: boolean; updateNeedsMacos?: boolean; updateCheckFails?: boolean; fitCase?: any; empty?: boolean; emptyMlx?: boolean; fullCatalog?: boolean; noDecode?: boolean; offline?: boolean; failDownload?: boolean; measurements?: boolean; variants?: boolean; failNative?: boolean; hardware?: any; library?: any[]; installed?: any[]; stats?: any; measured?: number; residentBytes?: number; missing?: 'cached'|'empty'; answerExtra?: string} = {}) {
  await page.addInitScript(({catalog, mlxCatalog, options}) => {
    const w = window as any;
    let sequence = 0;
    const callbacks = new Map<number, Function>();
    const counters = new Map<number, number>();
    const emit = (channel: any, message: any) => {
      const id = channel.id;
      const index = counters.get(id) ?? 0;
      counters.set(id, index + 1);
      callbacks.get(id)?.({index, message});
    };
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const models = catalog.slice(0, 2).map((p: any, i: number) => ({
      id:p.id,name:p.name,family:p.family,size_bytes:options.measurements ? (i===0 ? 16e9 : 4.9e9) : (i+1)*1024**3,status:'installed',parameter_size:options.measurements?'8B':'1.2B',
      quantization:options.measurements?'F16':'Q8_0',context_tokens:131072,modified_at:new Date().toISOString(),publisher:p.publisher,arch:options.fitCase ? options.fitCase.arch : options.measurements?{architecture:"llama",block_count:16,head_count_kv:8,key_length:64,value_length:64}:null,
    }));
    // Each entry changes the installed model at its index; extra entries are further installed models.
    (options.installed ?? []).forEach((change: any, i: number) => { models[i] = {...(models[i] ?? {...models[0],arch:null}),...change}; });
    const hardware = {chip:'Apple M4',arch:'aarch64',memory_bytes:16*1024**3,gpu_memory_limit_bytes:12713115648,total_cores:10,performance_cores:4,
      efficiency_cores:6,gpu_cores:10,os_version:'26.0',apple_silicon:true,model_name:'Mac',...options.hardware};
    const stats: any = {done_reason:'stop',...(options.measurements ? {eval_count:42,eval_duration_ns:2e9,prompt_eval_count:100,prompt_eval_cached_count:90,prompt_eval_duration_ns:1e7,ttft_ms:80,total_duration_ns:3e9,load_duration_ns:2e9} : {eval_count:32,eval_duration_ns:1e9,prompt_eval_count:20,prompt_eval_duration_ns:1e8,total_duration_ns:2e9,load_duration_ns:0}),...options.stats};
    const savedMlx: string[] = JSON.parse(localStorage.getItem('anchor.mlx-models')??'[]');
    const restoredMlx = mlxCatalog.filter((m:any)=>savedMlx.includes('/local/'+m.id.replaceAll('/','--'))).map((m:any)=>({name:m.id,path:'/local/'+m.id.replaceAll('/','--')}));
    const state = w.__e2e = {updateFail:true,models:options.empty?[]:models,calls:[] as any[],conversations:[] as any[],messages:{} as any,
      runs:[] as any[],sessions:[] as any[],mlxReports:[] as any[],mlxRows:[] as any[],mlxModels:options.emptyMlx?restoredMlx:[{name:'MLX Llama checkpoint',path:'/local/mlx-llama'}],mlxDownloadStop:false,mlxDownloadFail:false,version:'0.12',hold:false,failChat:'',failDownload:options.failDownload,chatStop:false,compareStop:false,benchStop:false,benchFail:false,offline:options.offline??false,missing:options.missing??null,stats,presets:[{id:'default',name:'Default',system:null,num_ctx:null,temperature:null,top_p:null,model:null,created_ms:0}]};
    const runFor = (model: string) => ({id:'run-'+Date.now(),model_name:model,model_digest:model,hw:{...hardware,key:'test'},
      quant:'Q8_0',suite_id:'anchor-scenarios',suite_version:6,prompt_id:'balanced',prompt_version:2,prompt_tokens:896,
      gen_tokens:1024,num_ctx:2048,repeats:1,decode_tps_median:options.noDecode?null:options.measurements?21:32,prefill_tps_median:options.measurements?1000:200,ttft_ms_median:options.measurements?80:100,
      source:'local',updated_at:Date.now(),match_quality:'exact',thermal_label:'sustained',env_start:null,env_end:null,
      rating:null,review:null,notes:null,resident_bytes:options.residentBytes??(options.variants?1.2*1024**3:null),load_ms:options.measurements?2000:null,kv_cache_type:"unknown",flash_attn:null,synced_at:null,
      ollama_version:state.version,prev_decode_tps_median:null,prev_ollama_version:null});
    if(options.measured) state.runs.push(...state.models.map((m:any)=>({...runFor(m.id),id:'measured-'+m.id,decode_tps_median:options.measured})));
    // The backend ranks and headlines the current suite only; history keeps every row.
    const current = (r:any) => r.suite_version>=6;
    w.__TAURI_INTERNALS__ = {
      transformCallback: (fn: Function) => {callbacks.set(++sequence,fn); return sequence;},
      unregisterCallback: (id: number) => callbacks.delete(id),
      convertFileSrc: (p: string) => p,
      invoke: async (cmd: string, args: any = {}) => {
        state.calls.push({cmd,args});
        switch(cmd) {
          case 'list_catalog': return catalog;
          case 'list_library': return state.library ?? options.library ?? [{name:'fixture-library',description:'Public download-size fixture',capabilities:[],sizes:['8b'],pulls:1,tag_count:1,updated:'today'}];
          case 'library_tags': return options.variants ? [['8b','q4','4.9GB'],['8b-instruct-q4_K_M','q4','4.9GB'],['8b-instruct-q8_0','q8','8.5GB'],['8b-instruct-fp16','f16','16GB'],['8b-instruct-q3_K_S','q3','3.7GB'],['8b-text-q4_K_M','t4','4.9GB'],['70b','70','43GB']]
            .map(([tag,digest,size])=>({tag:args.name+':'+tag,digest,size,context:'128K',modality:'text'})) : options.library ? [{tag:args.name+':'+args.name.split('-')[1],digest:'build',size:args.name.endsWith('-400b')?'240GB':'4.9GB',context:'128K',modality:'text'}] : [{tag:'fixture-library:8b',digest:'build',size:'4.9GB',context:'128K',modality:'text'}];
          case 'tag_arch': return models[0].arch;
          case 'hugging_face_models': {
            await sleep(150);
            if(state.hubOffline) throw "Anchor couldn't reach Hugging Face. Check your internet connection and try again.";
            const model=(id:string,params_b:number|null,downloads:number)=>({id,downloads,updated:'2026-12-09T10:00:00.000Z',params_b,context_tokens:params_b?131072:null});
            if(!args.query) return [model('acme/Huge-400B-GGUF',400,9_400_000),model('acme/Acme-7B-Instruct-GGUF',7.2,196077),...Array.from({length:18},(_,i)=>model('acme/Popular-'+i+'-GGUF',2,9000-i))];
            return args.query==='nothing'?[]:args.query==='giants'?[model('acme/Huge-400B-GGUF',400,9_400_000)]:[model('acme/Acme-7B-Instruct-GGUF',7.2,196077),model('other/Unmeasured-GGUF',null,12)];
          }
          case 'hugging_face_repo': {
            await sleep(150);
            if(args.input.includes('private')) throw "Anchor can't open this repo. It may be private or need you to accept its terms on Hugging Face.";
            const version=(file:string,quant:string|null,gb:number,described=true)=>({id:'hf.co/acme/Acme-7B-Instruct-GGUF:'+(quant??file),file,quant,size_bytes:gb*1e9,digest:file,described});
            return {id:'acme/Acme-7B-Instruct-GGUF',downloads:196077,license:'apache-2.0',updated:'2026-10-08T14:01:10.000Z',params_b:7.2,context_tokens:131072,projector_bytes:0,split:2,skipped:1,
              versions:[version('Acme-7B-Instruct-Q4_K_M.gguf','Q4_K_M',4.4),version('Acme-7B-Tiny-draft.gguf',null,5,false),version('Acme-7B-Instruct-Q8_0.gguf','Q8_0',7.7),version('Acme-7B-Instruct-F32.gguf','F32',29)],
              linked:args.input.includes('Q8_0')?'hf.co/acme/Acme-7B-Instruct-GGUF:Q8_0':null};
          }
          case 'hugging_face_arch': await sleep(600);return {architecture:'llama',block_count:32,head_count:32,head_count_kv:8,key_length:128,value_length:128};
          case 'list_models': if(state.offline) throw 'Ollama is not reachable'; if(state.missing==='empty') throw "Ollama isn't installed (or couldn't be found). Install it from https://ollama.com to manage local models."; return state.models;
          case 'get_hardware_profile': case 'refresh_hardware_profile': return hardware;
          case 'get_server_status': return {reachable:!state.offline&&!state.missing,installed:!state.missing,version:state.offline||state.missing?null:state.version,host:'http://localhost:11434',local:true,managed:!state.offline&&!state.missing};
          case 'running_models': return structuredClone(state.running ?? []);
          case 'prompt_cuts': return (state.cuts ?? []).splice(0);
          case 'model_num_ctx': return state.models.find((m:any)=>m.id===args.model)?.num_ctx ?? null;
          case 'list_presets': return structuredClone(state.presets);
          case 'save_preset': state.presets=state.presets.filter((p:any)=>p.id!==args.preset.id).concat(args.preset); return;
          case 'delete_preset': state.presets=state.presets.filter((p:any)=>p.id!==args.id);state.conversations.forEach((c:any)=>{if(c.preset_id===args.id)c.preset_id=null;});return;
          case 'set_conversation_preset': { const c=state.conversations.find((c:any)=>c.id===args.id); if(c)c.preset_id=args.presetId; return; }
          case 'list_conversations': return structuredClone(state.conversations);
          case 'create_conversation': {const c={id:'chat-'+(++sequence),title:'New chat',model:args.model,preset_id:args.presetId,created_ms:Date.now(),updated_ms:Date.now()};state.conversations.unshift(c);state.messages[c.id]=[];return c;}
          case 'conversation_messages': return structuredClone(state.messages[args.id] ?? []);
          case 'run_chat': {
            state.chatStop=false;
            const id=args.conversationId;
            // As in the backend, waiting for another run and failing to start both come before the message is saved.
            while(state.hold&&!state.chatStop) await sleep(20);
            if(state.failChat) throw state.failChat;
            if(state.chatStop) {emit(args.onEvent,{kind:'result',response:'',thinking:'',stats:{}});return;}
            state.messages[id].push({id:'user',role:'user',content:args.content,thinking:null,stats_json:null,created_ms:Date.now()});
            emit(args.onEvent,{kind:'loading',model:args.model}); await sleep(150);
            if(options.longChat) { for(let i=0;!state.chatStop;i++){ emit(args.onEvent,{kind:'token',text:'Paragraph '+i+': '+('Streaming text for reading. '.repeat(20))+'\n\n'});await sleep(80); } }
            emit(args.onEvent,{kind:'token',text:'A useful local answer.'}); await sleep(350);
            state.messages[id].push({id:'answer',role:'assistant',content:'A useful local answer.',thinking:null,stats_json:JSON.stringify(stats),created_ms:Date.now()});
            emit(args.onEvent,{kind:'result',response:'A useful local answer.',thinking:'',stats});return;
          }
          case 'stop_chat': state.chatStop=true;return;
          case 'download_model': {
            emit(args.onEvent,{status:'downloading',total:100,completed:10});await sleep(args.id.startsWith('hf.co/')?1200:400);
            const cancelled=()=>state.calls.some((c:any)=>c.cmd==='cancel_download'&&c.args.id===args.id);
            while(state.hold&&!cancelled()) await sleep(20);
            if(state.failDownload) throw 'connection lost';
            if(cancelled()) throw 'cancelled';
            // Ollama reports no quant for Hugging Face downloads.
            const p=catalog.find((p:any)=>p.id===args.id);state.models.push({...models[0],...(p?{id:p.id,name:p.name}:{id:args.id,name:args.id,quantization:'unknown'})});return;
          }
          case 'cancel_download': return;
          case 'remove_model': state.models=state.models.filter((m:any)=>m.id!==args.id);return;
          case 'compare_models': {
            state.compareStop=false;
            for(const [i,model] of args.models.entries()) {
              const slot='abc'[i];
              if(state.compareStop) {emit(args.onEvent,{kind:'failed',slot,message:'Comparison stopped'});continue;}
              emit(args.onEvent,{kind:'status',slot,phase:'generating'});emit(args.onEvent,{kind:'token',slot,text:'Answer from '});await sleep(400);
              while(state.hold&&!state.compareStop) await sleep(20);
              if(state.compareStop) {emit(args.onEvent,{kind:'failed',slot,message:'cancelled'});continue;}
              emit(args.onEvent,{kind:'token',slot,text:model});
              emit(args.onEvent,{kind:'result',slot,response:'Answer from '+model+(options.answerExtra??''),stats:{...stats}});
            }return args.models.map((m:string)=>'digest-'+m);
          }
          // Kept in localStorage, as the backend keeps them across launches.
          case 'list_comparisons': return JSON.parse(localStorage.getItem('e2e.comparisons')??'[]').sort((a:any,b:any)=>b.created_ms-a.created_ms);
          case 'save_comparison': case 'delete_comparison': {
            const rest=JSON.parse(localStorage.getItem('e2e.comparisons')??'[]').filter((c:any)=>c.id!==(args.id??args.comparison.id));
            localStorage.setItem('e2e.comparisons',JSON.stringify(args.comparison?[...rest,args.comparison]:rest));return;
          }
          case 'stop_comparison':state.compareStop=true;return;
          case 'list_prompt_sets': return JSON.parse(localStorage.getItem('e2e.sets')??'[]');
          case 'save_prompt_set': case 'delete_prompt_set': {
            const rest=JSON.parse(localStorage.getItem('e2e.sets')??'[]').filter((s:any)=>s.id!==(args.id??args.set.id));
            localStorage.setItem('e2e.sets',JSON.stringify(args.set?[...rest,args.set]:rest));return;
          }
          case 'run_prompt_set': {
            state.compareStop=false;const total=args.set.prompts.length*2;
            for(let done=0;done<total;done++) {emit(args.onEvent,{done,total});await sleep(150);if(state.compareStop)return null;}
            // The first model always writes "alpha", and is shown second on every other prompt.
            const comparison={id:'set-'+Date.now(),created_ms:Date.now(),set_name:args.set.name,models:args.models.map((model:string)=>({model,digest:'digest-'+model})),
              prompts:args.set.prompts.map((prompt:string,i:number)=>({prompt,answers:['alpha','beta'].map(word=>({text:'Reply '+word+' '+(i+1)+(options.answerExtra??''),stats:{...stats}})),swapped:i%2===1,choice:null}))};
            localStorage.setItem('e2e.comparisons',JSON.stringify([...JSON.parse(localStorage.getItem('e2e.comparisons')??'[]'),comparison]));return comparison.id;
          }
          case 'create_context_copy': {
            await sleep(400);while(state.hold) await sleep(20);if(args.from===options.noTools) throw 'ollama error: unsupported architecture';
            const taken=state.models.find((m:any)=>m.id===args.name); if(taken) return {created:false,num_ctx:taken.num_ctx??null};
            state.models.push({...state.models.find((m:any)=>m.id===args.from),id:args.name,name:args.name,num_ctx:args.numCtx});return {created:true,num_ctx:args.numCtx};
          }
          case 'saved_tool_check': return structuredClone(state.toolChecks?.[args.model] ?? null);
          case 'stop_tool_check':state.toolStop=true;return;
          case 'check_tools': {
            state.toolStop=false;if(args.model===options.noTools) throw "This model can't be given tools in Ollama, so there is nothing to check.";
            for(let done=0;done<50;done++) {if(state.toolStop)return;emit(args.onEvent,{done,total:50});await sleep(10);while(state.hold&&!state.toolStop) await sleep(20);}
            const answer=(i:number,kind:string)=>({id:'q'+i,kind,outcome:'right',prompt:'Request '+i,tools:['a_tool'],reason:null,expected:kind==='none'?null:{name:'a_tool',arguments:{n:i}},calls:kind==='none'?[]:[{name:'a_tool',arguments:{n:i}}],text:''});
            const answers:any[]=Array.from({length:50},(_,i)=>answer(i,i<20?'one':i<40?'choose':'none'));
            Object.assign(answers[0],{outcome:'wrong_type',prompt:'Find the prime factors of the number 123456.',reason:'number was "123456", expected 123456',expected:{name:'number_analysis_prime_factors',arguments:{number:123456}},calls:[{name:'number_analysis_prime_factors',arguments:{number:'123456'}}]});
            Object.assign(answers[25],{outcome:'wrong',prompt:'What is the capital of Brazil?',reason:"Didn't call a tool",expected:{name:'country_info_capital',arguments:{country:'Brazil'}},calls:[],text:'The capital of Brazil is Brasília.'});
            Object.assign(answers[45],{outcome:'wrong',prompt:'Who won the FIFA World Cup 2010?',reason:'Called stock_ticker, but no tool fits this request',calls:[{name:'stock_ticker',arguments:{company_name:'FIFA',ticker_symbol:'FIFA',exchange:'NYSE'}}]});
            state.toolChecks={...state.toolChecks,[args.model]:{model:args.model,digest:'build',question_set:'test',ollama_version:state.version,finished_ms:Date.now(),answers}};return;
          }
          case 'saved_checks': return structuredClone(Object.fromEntries(state.models.map((m:any)=>[m.id,{tool_check:state.toolChecks?.[m.id]??null,prompt_wait:state.promptWaits?.[m.id]??null,tool_check_outdated:false,prompt_wait_outdated:false,rule_check:state.ruleChecks?.[m.id]??null,rule_check_outdated:false,...state.outdated?.[m.id]}])));
          case 'saved_rule_check': return structuredClone(state.ruleChecks?.[args.model] ?? null);
          case 'stop_rule_check':state.ruleStop=true;return;
          case 'check_rules': {
            state.ruleStop=false;
            for(let done=0;done<30;done++) {if(state.ruleStop)return;emit(args.onEvent,{done,total:30});await sleep(15);while(state.hold&&!state.ruleStop) await sleep(20);}
            const answers=Array.from({length:30},(_,i)=>({rule:'Rule '+i%10,question:'Question about rule '+i%10,length:[1000,6000,13000][Math.floor(i%15/5)],right:true,text:'Fine'}));
            Object.assign(answers[14],{rule:'Always write dates as YYYY-MM-DD.',right:false,text:'People landed on July 20, 1969.'});
            state.ruleChecks={...state.ruleChecks,[args.model]:{model:args.model,digest:'build',rule_set:'test',ollama_version:'0.11',finished_ms:Date.now(),answers}};return;
          }
          case 'saved_prompt_wait': return structuredClone(state.promptWaits?.[args.model] ?? null);
          case 'stop_prompt_wait':state.waitStop=true;return;
          case 'measure_prompt_wait': {
            state.waitStop=false;
            for(const size of args.sizes) {emit(args.onEvent,size);for(let i=0;i<40||state.hold===true||state.hold===size;i++){if(state.waitStop)return null;await sleep(10);}}
            // The second model rereads the chat, fails its larger size and was measured on an older Ollama.
            const rough=args.model===catalog[1].id;
            const sizes=args.sizes.map((n:number)=>({num_ctx:n,prompt_tokens:Math.round(n*0.8),first_ms:n*1.1,next_ms:rough?n*1.1:420,next_reused_tokens:rough?4:Math.round(n*0.79),...(rough?{}:{decode_tps:24})}));
            const wait={model:args.model,digest:'build',ollama_version:rough?'0.11':state.version,finished_ms:Date.now(),
              sizes:rough?sizes.slice(0,1):sizes,failed:rough?["16K: Ollama reused 500 tokens from an earlier prompt, so the text wasn't all new. Check again."]:[]};
            state.promptWaits={...state.promptWaits,[args.model]:wait};return wait;
          }
          case 'bench_runs_for_model': return state.runs.filter((r:any)=>current(r)&&(!args.model||r.model_name===args.model));
          case 'bench_history': return state.runs;
          case 'bench_sessions': return state.sessions;
          case 'mlx_models': return structuredClone(state.mlxModels);
          case 'mlx_catalog': return mlxCatalog.map((m:any)=>({...m,path:state.mlxModels.find((local:any)=>local.name===m.id)?.path??null}));
          case 'download_mlx_model': {
            state.mlxDownloadStop=false;
            const model=mlxCatalog.find((m:any)=>m.id===args.id),total=model.files.reduce((n:number,f:any)=>n+f.bytes,0);
            emit(args.onEvent,{status:'Downloading model.safetensors',completed:Math.floor(total/3),total});
            await sleep(1300);
            if(state.mlxDownloadStop)throw 'cancelled';
            if(state.mlxDownloadFail)throw 'Network connection lost';
            emit(args.onEvent,{status:'Verifying model.safetensors',completed:total,total});await sleep(200);
            const local={name:model.id,path:'/local/'+model.id.replaceAll('/','--')};state.mlxModels.push(local);return local;
          }
          case 'cancel_mlx_download':state.mlxDownloadStop=true;return;
          case 'choose_mlx_model': return {name:'Imported Llama checkpoint',path:'/local/imported-llama'};
          case 'mlx_suite_report': return state.mlxReports.find((r:any)=>r.session_id===args.id);
          case 'mlx_suite_runs': return state.mlxRows.filter((r:any)=>(!args.modelPath||r.model_path===args.modelPath)&&(!args.promptId||r.prompt_id===args.promptId));
          case 'run_mlx_suite': {
            state.benchStop=false;emit(args.onEvent,{kind:'status',message:'Preparing MLX with uv…'});
            await sleep(900);
            if(options.failNative) throw 'Could not start uv for MLX. Install uv and try again.';
            const cancelled=state.benchStop,id='mlx-suite-'+Date.now(),outcome=cancelled?'cancelled':'completed';
            const names=['classify','summarize','balanced','expand','creative','rag','draft','codegen','reasoning'];
            const rows=cancelled?[]:names.map((name,i)=>({...runFor(args.modelPath),id:id+':'+name,model_path:args.modelPath,model_name:'MLX Llama checkpoint',suite_id:'anchor-mlx-scenarios',prompt_id:name,decode_tps_median:name==='classify'?null:32,num_ctx:i===0?1024:i<5?2048:i<8?4096:8192,quant:'4-bit',ollama_version:null,resident_bytes:null,notes:'MLX-LM diagnostic phase rates'}));
            for(const [i,row] of rows.entries()){emit(args.onEvent,{kind:'scenario_started',scenario_id:row.prompt_id,num_ctx:row.num_ctx,index:i+1,total:9});emit(args.onEvent,{kind:'scenario_done',run:row,index:i+1,total:9});}
            state.mlxRows.push(...rows);
            const result={session_id:id,model_name:'MLX Llama checkpoint',outcome,error:null,runtime_version:'MLX 0.32.4 / MLX-LM 0.31.3',report:{protocol_version:1,boundaries_validated:!cancelled,boundary_checks:[{name:'Live allocation',passed:true},{name:'Peak reset with live allocations',passed:true}],identity_unchanged:cancelled?null:true,load_peak_bytes:900e6,memory:cancelled?[]:Array.from({length:21},(_,plan_index)=>({plan_index,baseline_active_bytes:600e6,baseline_cache_bytes:0,peak_bytes:1e9})),rate_status:'diagnostic',comparison_eligible:false,quality:'unchecked'}};
            state.mlxReports.unshift(result);
            state.sessions.unshift({id,protocol:'mlx_worker_text_v1',model_name:result.model_name,model_key:args.modelPath,hw_key:'test',created_at:Date.now(),outcome,error:null,planned_attempts:21,recorded_attempts:cancelled?2:21,formula_version:3});
            emit(args.onEvent,{kind:'done',runs:rows});return rows;
          }
          case 'latest_measurements': return Object.values(Object.fromEntries(state.runs.filter(current).map((r:any)=>[r.model_name,r])));
          case 'run_benchmark': {
            state.benchStop=false;emit(args.onEvent,{kind:'status',message:'Warming up'});
            while(state.hold&&!state.benchStop) await sleep(20);
            if(state.benchFail) {
              const row={...runFor(args.model),id:'partial-'+Date.now(),prompt_id:'classify',prompt_tokens:768,gen_tokens:32,num_ctx:1024,decode_tps_median:null};
              emit(args.onEvent,{kind:'scenario_started',scenario_id:'classify',num_ctx:1024,index:1,total:9});
              emit(args.onEvent,{kind:'scenario_done',run:row,index:1,total:9});
              emit(args.onEvent,{kind:'scenario_started',scenario_id:'balanced',num_ctx:2048,index:2,total:9});
              await sleep(1400);
              state.runs.push(row);
              state.sessions.unshift({id:'failed-'+Date.now(),protocol:'ollama_http_serving',model_name:args.model,hw_key:'test',created_at:Date.now(),outcome:'failed',error:'Generation interrupted by the runtime',planned_attempts:21,recorded_attempts:3,formula_version:3});
              throw 'Generation interrupted by the runtime';
            }
            if(options.measurements) {emit(args.onEvent,{kind:'sample',chunks_per_sec:12});await sleep(500);}
            await sleep(700);
            const runs=state.benchStop?[]:[runFor(args.model)];state.runs.push(...runs);
            state.sessions.unshift({id:'session-'+Date.now(),model_name:args.model,hw_key:'test',created_at:Date.now(),outcome:state.benchStop?'cancelled':'completed',error:null,planned_attempts:2,recorded_attempts:state.benchStop?1:2,formula_version:3});
            if(options.measurements && runs.length) {emit(args.onEvent,{kind:"scenario_started",scenario_id:"balanced",num_ctx:2048,index:1,total:9});emit(args.onEvent,{kind:"scenario_done",run:runs[0],index:1,total:9});}
            emit(args.onEvent,{kind:'done',runs});return runs;
          }
          case 'stop_benchmark':state.benchStop=true;return;
          case 'scan_storage':return {root:'/test/models',blobs_bytes:3*1024**3,manifests_bytes:100,orphaned_bytes:0,dedup_savings_bytes:state.models.filter((m:any)=>m.num_ctx).reduce((n:number,m:any)=>n+m.size_bytes,0),orphaned_blobs:[],unreadable_manifests:0};
          case 'storage_freed': return args.models.length*1024**2;
          case 'unload_model': return;
          case 'plugin:updater|check': if(options.updateCheckFails)throw 'fixture endpoint unavailable';return options.availableUpdate?{rid:42,currentVersion:'1.0.0',version:'1.0.1',body:'Fixture update',rawJson:{minimum_system_version:'15.0'}}:null;
          case 'os_supports': return args.minimum==='15.0'&&!options.updateNeedsMacos;
          case 'plugin:updater|download_and_install': emit(args.onEvent,{event:'Started',data:{contentLength:100}});await sleep(150);if(state.updateFail)throw 'fixture package download failed';emit(args.onEvent,{event:'Progress',data:{chunkLength:100}});return;
          case 'restart_app': return;
          case 'plugin:opener|open_url': return;
          default: throw new Error('Unhandled E2E command: '+cmd);
        }
      },
    };
  }, {catalog:options.fullCatalog?fullCatalog:catalog,mlxCatalog,options});
  await page.goto('/');
  await expect(page.getByRole('heading',{name:'Explore',exact:true})).toBeVisible();
}
const nav = (page: Page, name: string) => ({click: async () => { await page.getByRole('navigation',{name:'Tools'}).getByRole('button',{name,exact:true}).click(); }});
/** While on, simulated runs go on until they are stopped, so a test never races a slow machine. A context size holds a long-prompt check there. */
const hold = (page: Page, on: boolean | number) => page.evaluate(on => { (window as any).__e2e.hold = on; }, on);
async function selectModel(page: Page, label: string, name: string) {
  await page.getByRole('combobox',{name:label}).click();
  await page.getByRole('option').filter({hasText:name}).first().click();
}

// In a narrow window an open model takes the list's place, so the way to another model is back through the list.
async function toList(page: Page) {
  const back=page.getByRole('button',{name:/^Back to (Installed|Find)$/});
  if(await back.isVisible()) await back.click();
}
// A check's table, misses and notes sit behind its row.
async function expand(section: Locator) {
  const row=section.locator('button[aria-expanded]').first();
  if(await row.getAttribute('aria-expanded')==='false') await row.click();
}

test('models → inspect → context → try → navigation preserves conversation and draft',async ({page})=>{
  await boot(page);
  await expect(page.getByRole('navigation',{name:'Tools'}).getByRole('button',{name:'Explore',exact:true})).toHaveAttribute('aria-current','page');
  await expect(page.getByText('Select a model to see its details.')).toHaveCount(0);
  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  const inspector=page.getByRole('region',{name:'Model inspector'});
  await expect(inspector).toContainText('Q8_0');
  const headroom=await inspector.innerText();
  await page.getByLabel('Fit context').selectOption('32768');
  expect(await inspector.innerText()).not.toBe(headroom);
  await page.getByRole('button',{name:'Try model'}).click();
  await expect(page.getByRole('combobox',{name:'Chat model'})).toContainText(catalog[0].name);
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('Explain a local model');
  await hold(page,true);
  await page.getByRole('button',{name:'Send message'}).click();
  await nav(page,'Explore').click();
  await expect(page.getByRole('status',{name:'Activity'})).toContainText('Trying');
  await hold(page,false);
  await nav(page,'Try').click();
  await expect(page.getByText('A useful local answer.',{exact:true})).toBeVisible();
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('A draft worth keeping');
  await nav(page,'Explore').click();await nav(page,'Try').click();
  await expect(page.getByRole('textbox',{name:'Message',exact:true})).toHaveValue('A draft worth keeping');
  expect(await page.evaluate(()=> (window as any).__e2e.conversations.length)).toBe(1);
  expect(await page.evaluate(()=> (window as any).__e2e.presets.find((p:any)=>p.id==='trial-context-32768').num_ctx)).toBe(32768);
  // This chat shows the context it was opened at; nothing else lists it as a preset.
  await expect(page.getByRole('combobox',{name:'Inference preset'})).toContainText('32K context');
  await nav(page,'Settings').click();await page.getByRole('button',{name:'Inference presets',exact:true}).click();await page.getByRole('combobox',{name:'Editing'}).click();
  await expect(page.getByRole('option')).toHaveText(['Default']);
});

for(const width of [800,1440]) test(`streaming chat respects reading position and contains scrolling at ${width}`,async({page})=>{
  await page.setViewportSize({width,height:700});
  await boot(page,{longChat:true});
  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  await page.getByRole('button',{name:'Try model'}).click();
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('Give me a long answer');
  await page.getByRole('button',{name:'Send message'}).click();
  const log=page.getByRole('log',{name:'Conversation'});
  await expect.poll(()=>log.evaluate(el=>el.scrollHeight-el.clientHeight)).toBeGreaterThan(500);
  await log.hover();
  for(let i=0;i<20&&await log.evaluate(el=>el.scrollTop)>0;i++) await page.mouse.wheel(0,-800);
  await expect.poll(()=>log.evaluate(el=>el.scrollTop)).toBe(0);
  const length=(await log.innerText()).length;
  await expect.poll(async()=>(await log.innerText()).length).toBeGreaterThan(length+500);
  expect(await log.evaluate(el=>el.scrollTop)).toBe(0);
  await page.screenshot({path:test.info().outputPath(`chat-reading-${width}.png`)});
  await log.evaluate(el=>{el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event('scroll'));});
  const resumed=(await log.innerText()).length;
  await expect.poll(async()=>(await log.innerText()).length).toBeGreaterThan(resumed+500);
  expect(await log.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight)).toBeLessThan(48);
  expect(await page.evaluate(()=>document.documentElement.scrollHeight)).toBe(700);
  expect(await page.evaluate(()=>window.scrollY)).toBe(0);
  await page.getByRole('button',{name:'Stop generating',exact:true}).click();
});

test('Find suggestions use installed metadata, filter and keyboard selection',async({page})=>{
  await boot(page);await page.getByRole('tab',{name:'Find',exact:true}).click();
  await page.getByLabel('Filter suggested models').fill(catalog[0].name);
  await expect(page.getByRole('button',{name:'Inspect '+catalog[2].name,exact:true})).toHaveCount(0);
  const result=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
  await expect(page.locator('.row-item').filter({has:result})).toContainText('Q8_0');await result.focus();await page.keyboard.press('Enter');
  await expect(page.getByRole('region',{name:'Model inspector'})).toBeVisible();
});

test('empty installation → find → download → installed; removal requires confirmation',async({page})=>{
  await boot(page,{empty:true});await page.getByRole('button',{name:'Find a model',exact:true}).click();
  await page.getByLabel('Filter suggested models').fill(catalog[0].name);
  await hold(page,true);
  await page.getByRole('button',{name:'Download '+catalog[0].name,exact:true}).click();
  await expect(page.getByRole('status',{name:'Activity'})).toContainText('downloading');
  await hold(page,false);
  await page.getByRole('tab',{name:'Installed',exact:true}).click();
  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  await page.getByRole('button',{name:'Remove model',exact:true}).click();
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Remove model',exact:true}).click();
  await page.getByRole('alertdialog').getByRole('button',{name:'Remove',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Choose your first local model'})).toBeVisible();
});

test('comparison survives navigation and can be stopped elsewhere',async({page})=>{
  await boot(page);await nav(page,'Compare').click();
  await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
  await page.getByLabel('Prompt',{exact:true}).fill('Compare explanations');
  await hold(page,true);
  await page.getByRole('button',{name:'Run comparison'}).click();await nav(page,'Settings').click();
  await page.getByRole('status',{name:'Activity'}).getByRole('button',{name:'Stop comparison'}).click();
  await nav(page,'Compare').click();
  await expect(page.getByText('Comparison stopped').first()).toBeVisible();
  await expect(page.getByLabel('Prompt',{exact:true})).toHaveValue('Compare explanations');
  await hold(page,false);
  await page.getByRole('button',{name:'Run comparison'}).click();
  await expect(page.getByText('Answer from '+catalog[0].id,{exact:true})).toBeVisible();
  await expect(page.getByText('Answer from '+catalog[1].id,{exact:true})).toBeVisible();
});

test('model → benchmark handoff, cancellation, completion and stored results',async({page})=>{
  await boot(page);await page.getByRole('button',{name:'Inspect '+catalog[1].name,exact:true}).click();
  await page.getByRole('region',{name:'Model inspector'}).getByRole('button',{name:'Benchmark',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText(catalog[1].name);
  await hold(page,true);
  await page.getByRole('button',{name:'Run suite',exact:true}).click();await nav(page,'Explore').click();
  await page.getByRole('status',{name:'Activity'}).getByRole('button',{name:'Stop benchmark'}).click();
  await hold(page,false);
  await nav(page,'Benchmark').click();await expect(page.getByRole('button',{name:'Run suite',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  await expect(page.getByText('32.0',{exact:true}).first()).toBeVisible();
  await expect(page.getByRole('tab',{name:'Community',exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=> (window as any).__e2e.runs.length)).toBe(1);
  await expect(page.getByText('Ollama · decode speed after the first token',{exact:true})).toBeVisible();
  await expect(page.getByText('vs the fastest here',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('tab',{name:'Leaderboard',exact:true})).toHaveCount(0);
  await page.getByText('Run history',{exact:false}).first().click();
  await page.evaluate(()=>{
    new MutationObserver(records=>{for(const record of records)for(const node of record.addedNodes){if(node instanceof HTMLElement && node.textContent?.includes('Decode speed after first token'))(window as any).__cardText=node.textContent;}}).observe(document.body,{childList:true});
  });
  await page.getByRole('button',{name:'Share',exact:true}).click();
  const preview=page.getByRole('dialog',{name:'Share benchmark card'});
  await expect(preview).toContainText('Timing scope is runtime-specific.');
  await expect(preview.getByRole('img')).toBeVisible();
  const cardText=await page.evaluate(()=>(window as any).__cardText);
  expect(cardText).toContain('Decode speed after first token');
  expect(cardText).toContain('Runtime-specific timing · quality equivalence unchecked');
  expect(cardText).not.toMatch(/#\d+ on/);
  await preview.screenshot({path:test.info().outputPath('diagnostic-share.png')});
  await preview.getByRole('button',{name:'Close share preview'}).click();
  for(const width of [800,1440]){
    await page.setViewportSize({width,height:900});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath(`diagnostic-ranking-${width}.png`)});
  }
});

test('unavailable decode retains TTFT and cannot share a fabricated zero',async({page})=>{
  await boot(page,{noDecode:true});await nav(page,'Benchmark').click();
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  const row=page.getByRole('row').filter({hasText:'balanced'}).filter({hasText:'896'});
  await expect(row).toContainText('N/A');
  await page.getByText('Unavailable measurements',{exact:false}).click();
  await expect(page.getByText('N/A is never treated as zero.',{exact:false})).toBeVisible();
  await expect(page.getByText(/\b64\b.*\btokens?\b/).first(),'the minimum answer length is stated').toBeVisible();
  await expect(page.getByRole('region',{name:'Benchmark status'})).toContainText('First token 100 ms');
  await page.getByText('Run history',{exact:false}).first().click();
  await expect(page.getByRole('button',{name:'Share',exact:true})).toBeDisabled();
  await expect(page.getByRole('dialog',{name:'Share benchmark card'})).toHaveCount(0);
});

test('offline recovery and failed download are visible',async({page})=>{
  await boot(page,{offline:true,failDownload:true});await expect(page.getByRole('alert')).toContainText('not reachable');
  await page.evaluate(()=>{(window as any).__e2e.offline=false;});await page.getByRole('button',{name:'Retry',exact:true}).click();
  await expect(page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true})).toBeVisible();
  await page.getByRole('tab',{name:'Find',exact:true}).click();
  await page.getByRole('button',{name:'Download '+catalog[2].name,exact:true}).click();
  await expect(page.getByRole('status',{name:'Activity'})).toContainText('Download failed');
});

test('Ollama installed while the app is open is picked up without Retry',async({page})=>{
  await boot(page,{offline:true});await expect(page.getByRole('alert')).toContainText('not reachable');
  await page.evaluate(()=>{(window as any).__e2e.offline=false;});
  await expect(page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true})).toBeVisible({timeout:10_000});
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for(const width of [800,1000,1280]) test('minimum/default window fits core controls at '+width,async({page})=>{
  await page.setViewportSize({width,height:600});await boot(page);
  const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});await expect(row).toBeVisible();
  const rect=await row.boundingBox();expect(rect!.x+rect!.width).toBeLessThanOrEqual(width);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await row.click();await expect(page.getByRole('button',{name:'Try model'})).toBeVisible();
  await page.screenshot({path:test.info().outputPath('models-')+width+'.png',fullPage:true});
});

test('selected inspector brings actions into view and New chat starts an empty thread by keyboard', async({page})=>{
  await page.setViewportSize({width:800,height:600});
  await boot(page);
  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  const inspector=page.getByRole('region',{name:'Model inspector'});
  await expect(inspector).toBeFocused();
  const action=page.getByRole('button',{name:'Try model'});
  const rect=await action.boundingBox();
  expect(rect!.y).toBeGreaterThanOrEqual(0);
  expect(rect!.y+rect!.height).toBeLessThanOrEqual(600);
  await action.click();
  await page.getByRole('textbox',{name:'Message',exact:true}).fill('First trial');
  await page.getByRole('button',{name:'Send message'}).click();
  await expect(page.getByText('A useful local answer.',{exact:true})).toBeVisible();
  const fresh=page.getByRole('button',{name:'New chat',exact:true});
  await expect(fresh).toBeEnabled();
  await fresh.focus();await page.keyboard.press('Enter');
  await expect(page.getByText('A useful local answer.',{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=> (window as any).__e2e.conversations.length)).toBe(2);
});

// One bounded visual matrix for the native window sizes; transport data is synthetic.
for (const [width,height,theme] of [[1440,900,'dark'],[1000,700,'light'],[800,600,'dark']] as const) {
  test('tool workspace, keyboard and layout at '+width+' '+theme,async({page})=>{
    await page.emulateMedia({reducedMotion:'reduce'});
    await page.setViewportSize({width,height});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    const palette=await page.evaluate(()=>{const css=getComputedStyle(document.documentElement);return Object.fromEntries(['canvas','accent','ok','warn','danger'].map(name=>[name,css.getPropertyValue('--'+name).trim()]));});
    expect(palette).toEqual(theme==='dark'?{canvas:'#0a0a0b',accent:'#7a67de',ok:'#6bb58c',warn:'#d2ae74',danger:'#de9494'}:{canvas:'#f7f4ed',accent:'#9a7317',ok:'#377051',warn:'#7e611f',danger:'#9c4e49'});
    const capture=async(name:string)=>{
      const main=page.locator('main:visible');
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      expect(await main.evaluate(el=>el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({path:test.info().outputPath('revamp-'+width+'-'+theme+'-'+name+'.png')});
    };
    expect(await page.getByRole('navigation',{name:'Tools'}).getByRole('button').evaluateAll(buttons=>buttons.map(button=>button.getAttribute('aria-label')))).toEqual(['Explore','Benchmark','Try','Compare','Storage','Settings']);
    await capture('models');
    const modelRow=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
    await modelRow.click();await expect(page.getByRole('region',{name:'Model inspector'})).toBeFocused();
    await capture('inspector');
    await page.getByRole('button',{name:'Close model details'}).click();await expect(modelRow).toBeFocused();
    const toggle=page.getByRole('button',{name:'Toggle tool sidebar'});
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded',width<980?'true':'false');
    await nav(page,'Settings').click();
    await expect(page.getByRole('heading',{name:'Settings',exact:true})).toBeVisible();
    await toggle.click();
    await capture('settings');
    await nav(page,'Storage').click();
    const checkbox=page.getByRole('checkbox',{name:'Select '+catalog[0].name});
    await checkbox.focus();await page.keyboard.press('Space');
    await expect(checkbox).toBeChecked();
    await capture('storage');
    await nav(page,'Benchmark').click();await expect(page.getByRole('region',{name:'Benchmark status'})).toHaveCount(0);await capture('benchmarks');
    await nav(page,'Compare').click();
    await expect(page.getByRole('heading',{name:'Compare',exact:true})).toBeVisible();
    await capture('compare');
    await nav(page,'Explore').click();
    const tab=page.getByRole('tab',{name:'Find',exact:true});
    await tab.focus();await page.keyboard.press('Home');
    await expect(page.getByRole('tab',{name:'Installed',exact:true})).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('tab',{name:'Find',exact:true})).toBeFocused();
    await expect(page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true})).toBeVisible();
    await capture('find');
    await nav(page,'Try').click();await capture('try');
  });
}

for (const width of [800, 1440]) {
  test('measurement values, provenance and public download units at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(id=>localStorage.setItem('anchor.measured',JSON.stringify([{modelId:id,chip:'Apple M4',quant:'F16',tokPerSec:999,prompt:'old build',ts:1}])),catalog[0].id);
    await boot(page,{measurements:true});
    const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
    await expect(row).toContainText('14.9 GiB');
    await expect(row).toContainText('~6.4 tok/s');
    await expect(row).not.toContainText('999');
    await row.click();
    const inspector=page.getByRole('region',{name:'Model inspector'});
    await page.getByLabel('Fit context').selectOption('32768');
    await inspector.getByText('Memory and model details',{exact:true}).click();
    const detail = (label:string) => inspector.locator('dt').filter({hasText:label}).locator('+ dd');
    await expect(detail('Weights')).toHaveText('14.9 GiB');
    await expect(detail('KV cache at')).toHaveText('1.0 GiB');
    await expect(detail('Compute buffer')).toHaveText('0.13 GiB');
    await expect(detail('OS reserve')).toHaveText('2.4 GiB');
    await expect(inspector).toContainText('18.4 GiB estimated RAM');
    await expect(inspector).toContainText('f16 KV cache, one sequence, Flash Attention');
    await page.getByRole('button',{name:'Close model details'}).click();
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    await page.getByRole('button').filter({hasText:'fixture-library'}).click();
    await page.getByText('fixture-library:8b',{exact:true}).click();
    const download=page.getByRole('region',{name:'Model inspector'});
    await expect(download.getByRole('button',{name:'Download · 4.6 GiB'})).toBeVisible();
    await download.getByText('Memory and model details',{exact:true}).click();
    await expect(download.locator('dt').filter({hasText:'Weights'}).locator('+ dd')).toHaveText('4.6 GiB');
  });
}

test('comparison shows observed TTFT and benchmark distinguishes chunk rate from decode',async({page})=>{
  await boot(page,{measurements:true});
  await nav(page,'Compare').click();
  await selectModel(page,'Model A model',catalog[0].name);
  await selectModel(page,'Model B model',catalog[1].name);
  await expect(page.getByText('Both use the same fixed settings, with randomness off.')).toBeVisible();
  await page.getByLabel('Prompt',{exact:true}).fill('Compare measurement values');
  await page.getByRole('button',{name:'Run comparison',exact:true}).click();
  await expect(page.getByText('80 ms',{exact:true})).toHaveCount(2);
  await expect(page.getByText('First token',{exact:true})).toHaveCount(2);
  await expect(page.getByText('21.0 tok/s',{exact:true}).first()).toBeVisible();
  await expect(page.getByText('Load + prompt',{exact:true})).toHaveCount(0);
  await nav(page,'Benchmark').click();
  await selectModel(page,'Benchmark model',catalog[0].name);
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  await expect(page.getByRole('region',{name:'Benchmark status'})).toContainText('12.0 chunks/s');
  await expect(page.getByLabel('Received response chunks per second')).toBeVisible();
  await expect(page.getByRole('button',{name:'Run suite',exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'Benchmark status'})).toContainText('21.0 tok/s');
  const balanced=page.getByRole('row').filter({hasText:'balanced'}).filter({hasText:'1000'});
  await expect(balanced).toContainText('21.0');
  await expect(page.getByRole('link',{name:'Benchmark methodology'})).toHaveAttribute('href','https://github.com/amapara27/anchor/blob/main/docs/benchmark-methodology.md');
  await expect(page.getByText('In target',{exact:true})).toBeVisible();
  await expect(page.getByText('Out cap',{exact:true})).toBeVisible();
});

test('global fit context, per-quant table, quick measure, version flags and copyable commands',async({page})=>{
  await boot(page,{variants:true});
  await expect(page.getByRole('button',{name:'Fits at 4K',exact:true})).toBeVisible();
  await page.getByLabel('Fit context').selectOption('32768');
  await expect(page.getByRole('button',{name:'Fits at 32K',exact:true})).toBeVisible();
  await expect(page.getByText('fit @ 32K',{exact:true})).toBeVisible();

  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  const inspector=page.getByRole('region',{name:'Model inspector'});
  await expect(inspector).toContainText('at 32K');
  await inspector.getByText('Other quantizations (3)',{exact:true}).click();
  const quants=inspector.getByRole('region',{name:'Quantizations'});
  // Aliases of one build collapse to a row; other sizes (70b) and the text variant are not this model's quants.
  const quantRows=quants.getByRole('button',{name:/^Inspect /});
  await expect(quantRows).toHaveCount(3);
  await quants.getByRole('button',{name:'Show all 4',exact:true}).click();
  await expect(quantRows).toHaveCount(4);
  await expect(quants).toContainText('Q3_K_S');
  await expect(quants).not.toContainText(/(?<!con)text/);
  await expect(quants.getByRole('button',{name:'Inspect llama3.1:8b',exact:true})).toHaveAttribute('aria-current','true');
  await expect(quants).toContainText('Q8_0');
  await expect(quants).toContainText('F16');
  await expect(quants).not.toContainText('43GB');
  await quants.getByRole('button',{name:'Inspect llama3.1:8b-instruct-fp16',exact:true}).click();
  await expect(inspector).toContainText('llama3.1:8b-instruct-fp16');
  await expect(inspector.getByRole('button',{name:/^Download · /})).toBeVisible();

  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  await expect(inspector.getByText('measured',{exact:false})).toHaveCount(0);
  const speed=inspector.getByRole('region',{name:'Decode speed'});
  await speed.getByRole('button',{name:'Check decode speed',exact:true}).click();
  await expect(page.getByRole('status',{name:'Activity'})).toContainText('Measuring '+catalog[0].id);
  const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
  await expect(row).toContainText('32.0 tok/s');
  await expect(row).toContainText('measured');
  const call=await page.evaluate(()=>(window as any).__e2e.calls.find((c:any)=>c.cmd==='run_benchmark').args);
  expect([call.scenario,call.repeats]).toEqual(['balanced','fast']);
  await expect(inspector).toContainText('GiB predicted');
  await expect(inspector).toContainText('1.2 GiB observed');

  // A run from an older Ollama is flagged, with the speed change across the last upgrade.
  await page.evaluate(()=>{const r=(window as any).__e2e.runs.at(-1);Object.assign(r,{ollama_version:'0.11',prev_decode_tps_median:40,prev_ollama_version:'0.10'});window.dispatchEvent(new Event('anchor:measurements'));});
  await expect(row).toContainText('stale');
  await expect(speed).toContainText('stale');
  await expand(speed);
  await expect(inspector).toContainText('Measured on Ollama 0.11 (now 0.12)');
  await expect(inspector).toContainText('-20% vs Ollama 0.10');
  await page.screenshot({path:test.info().outputPath('features-inspector.png'),fullPage:true});

  await inspector.getByRole('button',{name:'Check decode speed again',exact:true}).click();
  await inspector.getByRole('button',{name:'Stop',exact:true}).click();
  await expect(inspector.getByRole('button',{name:'Check decode speed again',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).__e2e.runs.length)).toBe(1);

  await inspector.getByText('Use from other apps',{exact:true}).click();
  await expect(inspector).toContainText('ollama run '+catalog[0].id);
  await expect(inspector).toContainText('http://localhost:11434/v1/chat/completions');
});

test('execution evidence retains cancelled sessions without adding export controls', async ({page}) => {
  await boot(page);
  await nav(page, 'Benchmark').click();
  await page.getByRole('button', {name:'Run suite',exact:true}).click();
  await page.getByRole('button', {name:'Stop',exact:true}).click();
  await expect(page.getByRole('button', {name:'Run suite',exact:true})).toBeEnabled();
  await page.getByText('Run history', {exact:false}).first().click();
  const evidence = page.getByRole('region', {name:'Execution evidence'});
  await expect(evidence).toContainText('cancelled');
  for (const width of [800, 1440]) {
    await page.setViewportSize({width,height:900});
    await expect(evidence).toBeVisible();
    await expect(evidence.getByRole('button', {name:/Export JSON/})).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await evidence.screenshot({path:test.info().outputPath(`evidence-${width}.png`)});
  }
});

test('MLX uses the shared suite and named model picker with runtime-scoped history',async({page})=>{
  await boot(page);await nav(page,'Benchmark').click();
  await selectModel(page,'Benchmark runtime','MLX');
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText('MLX Llama checkpoint');
  await expect(page.getByLabel('MLX model folder')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Measure MLX',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  await expect(page.getByRole('region',{name:'Benchmark status'})).toContainText('Preparing MLX');
  await expect(page.getByRole('combobox',{name:'Benchmark runtime'})).toBeDisabled();
  await nav(page,'Explore').click();await nav(page,'Benchmark').click();
  await expect(page.getByRole('button',{name:'Run suite',exact:true})).toBeVisible();
  const classify=page.getByRole('row').filter({hasText:'classify'}).filter({hasText:'768'});
  await expect(classify).toContainText('N/A');
  const summarize=page.getByRole('row').filter({hasText:'summarize'}).filter({hasText:'1536'});
  await expect(summarize).toContainText('32.0');
  await page.getByText('Measurement checks',{exact:true}).click();
  await expect(page.getByText('Runtime-reported phase rates; timing boundaries are unverified.',{exact:true})).toBeVisible();
  await expect(page.getByRole('region',{name:'Suite results'})).not.toContainText(/\bdiagnostic\b/i);
  await page.getByText('Checks and memory windows',{exact:true}).click();
  const windows=page.getByRole('region',{name:'Memory windows'});
  await expect(windows.getByRole('row')).toHaveCount(22);
  expect(await windows.evaluate(el=>el.clientHeight<=256 && el.scrollHeight>el.clientHeight)).toBe(true);
  await windows.scrollIntoViewIfNeeded();
  await windows.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  await expect(windows.getByRole('row').last()).toBeInViewport();
  await page.screenshot({path:test.info().outputPath('memory-windows.png')});
  await page.getByText('Measurement checks',{exact:true}).click();
  for(const [width,theme] of [[800,'dark'],[1440,'light']] as const){
    await page.setViewportSize({width,height:900});await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await expect(summarize.getByText('32.0',{exact:true})).toBeInViewport();
    await expect(classify.getByText('100',{exact:true})).toBeInViewport();
    await page.screenshot({path:test.info().outputPath('mlx-shared-suite-')+width+'-'+theme+'.png'});
  }
  await page.getByText('Run history',{exact:false}).first().click();
  await page.evaluate(()=>{
    new MutationObserver(records=>{for(const record of records)for(const node of record.addedNodes){if(node instanceof HTMLElement && node.textContent?.includes('Decode speed after first token'))(window as any).__cardText=node.textContent;}}).observe(document.body,{childList:true});
  });
  await page.getByRole('button',{name:'Share',exact:true}).click();
  const preview=page.getByRole('dialog',{name:'Share benchmark card'});
  await expect(preview.getByRole('img')).toBeVisible();
  const cardText=await page.evaluate(()=>(window as any).__cardText);
  expect(cardText).toContain('MLX benchmark v6');
  expect(cardText).toContain('Runtime-specific timing · quality equivalence unchecked');
  expect(cardText).not.toMatch(/diagnostic/i);
  await preview.screenshot({path:test.info().outputPath('mlx-benchmark-share.png')});
  await preview.getByRole('button',{name:'Close share preview'}).click();
  await selectModel(page,'Benchmark runtime','Ollama');
  await expect(page.getByRole('region',{name:'Suite results'}).getByText('32.0',{exact:true})).toHaveCount(0);
  await selectModel(page,'Benchmark runtime','MLX');
  const evidence=page.getByRole('region',{name:'Execution evidence'});await expect(evidence).toContainText('MLX suite');
  await evidence.getByRole('button',{name:/View checks/}).click();
  await expect(evidence).toContainText('Timing and allocator checks passed');
  await expect(evidence.getByRole('button',{name:/Export JSON/})).toHaveCount(0);
  await expect(evidence.getByRole('checkbox',{name:/Include prompts and output/})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).__e2e.runs.length)).toBe(0);
});

test('installed models sort by decode speed and back',async({page})=>{
  await boot(page,{installed:[{size_bytes:6*1024**3}]});
  const rows=page.getByLabel('Installed model list').getByRole('button',{name:/^Inspect /});
  const names=()=>rows.evaluateAll(els=>els.map(el=>el.getAttribute('aria-label')));
  const speeds=()=>rows.evaluateAll(els=>els.map(el=>parseFloat(el.querySelector('[id^="model-speed"]')!.textContent!.replace('~',''))||-1));
  const before=await names();expect(before.length).toBeGreaterThan(1);
  const sort=page.getByRole('button',{name:'Sort by decode speed, fastest first'});
  await expect(sort).toHaveAttribute('aria-pressed','false');await sort.click();
  await expect(sort).toHaveAttribute('aria-pressed','true');
  const sorted=await speeds();expect(sorted).toEqual([...sorted].sort((a,b)=>b-a));
  expect(await names(),'the smaller, faster model moves up').not.toEqual(before);
  for(const [width,theme] of [[800,'dark'],[1440,'light']] as const){
    await page.setViewportSize({width,height:900});await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath('sorted-'+width+'-'+theme+'.png')});
  }
  await sort.click();expect(await names()).toEqual(before);
});

test('MLX shared-suite cancellation retains a cancelled execution',async({page})=>{
  await boot(page);await nav(page,'Benchmark').click();await selectModel(page,'Benchmark runtime','MLX');
  await page.getByRole('button',{name:'Run suite',exact:true}).click();await page.getByRole('region',{name:'Benchmark setup'}).getByRole('button',{name:'Stop',exact:true}).click();
  await expect(page.getByRole('button',{name:'Run suite',exact:true})).toBeVisible();await page.getByText('Run history',{exact:false}).first().click();
  await expect(page.getByRole('region',{name:'Execution evidence'})).toContainText('cancelled');
});

test('MLX shared-suite startup failure recovers and supports importing a checkpoint',async({page})=>{
  await boot(page,{empty:true,failNative:true});await nav(page,'Benchmark').click();await selectModel(page,'Benchmark runtime','MLX');
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('Run could not finish');
  await page.getByText('Error details',{exact:true}).click();
  await expect(page.getByText(/Install uv and try again/)).toBeVisible();
  await expect(page.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
  await selectModel(page,'Benchmark model','Add local checkpoint…');
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText('Imported Llama checkpoint');
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('anchor.mlx-models')??'[]'))).toContain('/local/imported-llama');
});

test('benchmark setup, progress and partial failure stay clear without reusing old results',async({page})=>{
  await boot(page);await nav(page,'Benchmark').click();
  await page.getByRole('button',{name:'Thorough',exact:true}).click();
  await expect(page.getByRole('region',{name:'Benchmark setup'})).toContainText('3 repeats each');
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  const balanced=page.getByRole('row').filter({hasText:'balanced'}).filter({hasText:'896'});
  await expect(balanced).toContainText('32.0');
  await page.evaluate(()=>{(window as any).__e2e.benchFail=true;});
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  await expect(balanced).toContainText('Running');
  await expect(balanced).not.toContainText('32.0');
  await expect(page.getByRole('progressbar',{name:'Benchmark scenarios completed'})).toHaveAttribute('aria-valuenow','1');
  await expect(page.getByRole('combobox',{name:'Benchmark runtime'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'Thorough',exact:true})).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('Run could not finish');
  await expect(balanced).toContainText('Failed');
  await expect(page.getByRole('region',{name:'Benchmark status'})).toContainText('1 of 9 workloads completed this run');
  await expect(page.getByRole('row').filter({hasText:'classify'}).filter({hasText:'768'})).toContainText('N/A');
  await expect(page.getByRole('alert').getByText('Generation interrupted by the runtime',{exact:true})).toBeHidden();
  await page.getByText('Error details',{exact:true}).click();
  await expect(page.getByRole('alert').getByText('Generation interrupted by the runtime',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
  for(const [width,theme] of [[800,'dark'],[1440,'light']] as const){
    await page.setViewportSize({width,height:900});await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;},theme);
    await page.getByRole('heading',{name:'Benchmark',exact:true}).scrollIntoViewIfNeeded();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath(`benchmark-failure-${width}-${theme}.png`)});
  }
  await page.getByText('Run history',{exact:false}).first().click();
  await expect(page.getByText('Needs attention',{exact:true})).toBeVisible();
  const evidence=page.getByRole('region',{name:'Execution evidence'});
  await expect(evidence).toContainText('failed');
  await expect(evidence).toContainText('3/21 attempts saved');
});

test('curated MLX models download, cancel across navigation, retry and become benchmark-ready', async({page}) => {
  await boot(page, {emptyMlx:true});await nav(page,'Benchmark').click();await selectModel(page,'Benchmark runtime','MLX');
  const setup=page.getByRole('region',{name:'Benchmark setup'});
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText('Llama 3.2 1B Instruct · 4-bit');
  await expect(setup.getByText(/download · Apple Silicon/)).toBeVisible();
  await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toHaveCount(0);
  await page.getByRole('combobox',{name:'Benchmark model'}).click();
  await expect(page.getByRole('option')).toHaveCount(mlxCatalog.length+1);
  await expect(page.getByRole('option').filter({hasText:'8-bit'})).toBeVisible();
  await page.setViewportSize({width:800,height:700});
  await page.screenshot({path:test.info().outputPath('mlx-catalog-800-dark.png'),animations:'disabled'});
  await page.keyboard.press('Escape');
  await setup.getByRole('button',{name:'Download model',exact:true}).click();
  await expect(page.getByRole('progressbar',{name:'MLX model download'})).toBeVisible();
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toBeDisabled();
  await page.screenshot({path:test.info().outputPath('mlx-download-800-dark.png'),animations:'disabled'});
  await nav(page,'Explore').click();
  await page.getByRole('button',{name:'Cancel MLX download',exact:true}).click();
  await nav(page,'Benchmark').click();
  await expect(setup).toContainText('Download cancelled. Retry to reuse cached files.');
  await expect(setup.getByRole('button',{name:'Download model',exact:true})).toBeEnabled();
  await page.evaluate(()=>{(window as any).__e2e.mlxDownloadFail=true;});
  await setup.getByRole('button',{name:'Download model',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('MLX model setup could not finish');
  await expect(page.getByText('Network connection lost',{exact:false})).not.toBeVisible();
  await page.getByText('Error details',{exact:true}).click();
  await expect(page.getByText('Network connection lost',{exact:false})).toBeVisible();
  await page.evaluate(()=>{(window as any).__e2e.mlxDownloadFail=false;});
  await setup.getByRole('button',{name:'Download model',exact:true}).click();
  await expect(setup).toContainText('Model ready. Run the suite when you’re ready.');
  await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Cancel MLX download',exact:true})).toHaveCount(0);
  await page.setViewportSize({width:1440,height:900});
  await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
  await page.getByRole('combobox',{name:'Benchmark model'}).click();
  await expect(page.getByRole('option').filter({hasText:'4-bit'}).first()).toContainText('Ready');
  await page.screenshot({path:test.info().outputPath('mlx-catalog-1440-light.png'),animations:'disabled'});
  await page.keyboard.press('Escape');
  await setup.getByRole('button',{name:'Run suite',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='run_mlx_suite').length)).toBe(1);
  expect(await page.evaluate(()=>(window as any).__e2e.calls.find((c:any)=>c.cmd==='run_mlx_suite').args.modelPath)).toBe('/local/mlx-community--Llama-3.2-1B-Instruct-4bit');
  await expect(setup).not.toContainText('Run the suite when you’re ready.');
  await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeVisible();
  await page.reload();await nav(page,'Benchmark').click();await selectModel(page,'Benchmark runtime','MLX');
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText('Llama 3.2 1B Instruct · 4-bit');
  await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
});

test('shared text catalog keeps the chosen model across runtimes and downloads through either backend', async({page}) => {
  await boot(page,{fullCatalog:true});await nav(page,'Benchmark').click();
  const legacyVision=new Set(['llava:7b','llava:13b','llama3.2-vision:11b']);
  const textModels=fullCatalog.filter((m:any)=>!legacyVision.has(m.id)&&!m.capabilities.includes('embedding'));
  expect([...new Set(mlxCatalog.map((m:any)=>m.ollama_id))].sort()).toEqual(textModels.map((m:any)=>m.id).sort());
  const qwen=fullCatalog.find((m:any)=>m.id==='qwen2.5:7b');
  await selectModel(page,'Benchmark model',qwen.name);
  const setup=page.getByRole('region',{name:'Benchmark setup'});
  await expect(setup.getByRole('button',{name:'Download model',exact:true})).toBeEnabled();
  await selectModel(page,'Benchmark runtime','MLX');
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText(qwen.name+' · 4-bit');
  await selectModel(page,'Benchmark runtime','Ollama');
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText(qwen.name);
  await setup.getByRole('button',{name:'Download model',exact:true}).click();
  await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
  await selectModel(page,'Benchmark runtime','MLX');
  await expect(setup.getByRole('button',{name:'Download model',exact:true})).toBeEnabled();
  await setup.getByRole('button',{name:'Download model',exact:true}).click();
  await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
  await selectModel(page,'Benchmark runtime','Ollama');
  await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText(qwen.name);
  await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='run_mlx_suite'||c.cmd==='run_benchmark').length)).toBe(0);
});

test('current Qwen and Gemma generations are paired, downloadable and selectable across runtimes', async({page}) => {
  await boot(page,{fullCatalog:true});await nav(page,'Benchmark').click();
  const setup=page.getByRole('region',{name:'Benchmark setup'});
  for(const id of ['qwen3:0.6b','qwen3.5:0.8b','gemma3:270m','gemma4:e2b','qwen3.8:27b']){
    const profile=fullCatalog.find((m:any)=>m.id===id),pair=mlxCatalog.find((m:any)=>m.ollama_id===id);
    expect(profile).toBeDefined();expect(pair).toBeDefined();expect(pair.revision).toMatch(/^[a-f0-9]{40}$/);
    await selectModel(page,'Benchmark model',profile.name);
    await expect(setup.getByRole('button',{name:'Download model',exact:true})).toBeEnabled();
    await selectModel(page,'Benchmark runtime','MLX');
    await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText(pair.name);
    await setup.getByRole('button',{name:'Download model',exact:true}).click();
    await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
    await selectModel(page,'Benchmark runtime','Ollama');
    await expect(page.getByRole('combobox',{name:'Benchmark model'})).toContainText(profile.name);
    await setup.getByRole('button',{name:'Download model',exact:true}).click();
    await expect(setup.getByRole('button',{name:'Run suite',exact:true})).toBeEnabled();
  }
  expect(await page.evaluate(()=>(window as any).__e2e.calls.some((c:any)=>c.cmd==='run_mlx_suite'||c.cmd==='run_benchmark'))).toBe(false);
});

for(const c of fitCases){
  test('fit inspector renders measured architecture reference: '+c.name,async({page})=>{
    await boot(page,{fitCase:c});
    await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
    const inspector=page.getByRole('region',{name:'Model inspector'});
    await inspector.getByText('Memory and model details',{exact:true}).click();
    for(const [ctx,bytes] of c.windows){
      await page.getByLabel('Fit context').selectOption(String(ctx));
      await expect.poll(()=>inspector.locator('dt').filter({hasText:'KV cache at'}).evaluate(el=>el.nextElementSibling?.textContent)).toBe((bytes/1024**3).toFixed(1)+' GiB');
      await expect.poll(()=>inspector.locator('dt').filter({hasText:'Compute buffer'}).evaluate(el=>el.nextElementSibling?.textContent)).toBe((ctx*(ctx>32768?2048:ctx>4096?1024:512)*4/1024**3).toFixed(2)+' GiB');
    }
    await expect(inspector).not.toContainText('KV cache size is estimated from parameter count.');
  });
}

test('command palette navigates by keyboard and opens a model',async({page})=>{
  await boot(page);await page.getByRole('button',{name:'Search or run a command'}).click();
  const search=page.getByRole('textbox',{name:'Command palette search'});await expect(search).toBeFocused();
  await search.fill('Benchmark');await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'Benchmark',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Search or run a command'}).click();await search.fill(catalog[0].name);await page.keyboard.press('Enter');
  await expect(page.getByRole('region',{name:'Model inspector'})).toContainText(catalog[0].name);
  await page.getByRole('button',{name:'Search or run a command'}).click();await expect(search).toBeFocused();await page.keyboard.press('Escape');await expect(search).toHaveCount(0);
});

test('settings preset create edit apply delete and appearance persist across navigation',async({page})=>{
  await boot(page);await nav(page,'Settings').click();await page.getByRole('button',{name:'Cream',exact:false}).click();
  await expect.poll(()=>page.evaluate(()=>localStorage.getItem('anchor.theme'))).toBe('light');
  await page.getByRole('navigation',{name:'Settings sections'}).getByRole('button',{name:'Inference presets',exact:true}).click();
  await expect(page.getByRole('button',{name:'Delete',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'New',exact:true}).click();await page.getByLabel('Name',{exact:true}).fill('Concise test');
  await page.getByRole('textbox',{name:/^System prompt/}).fill('Answer briefly.');await page.getByRole('button',{name:'Save',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.presets.find((p:any)=>p.name==='Concise test')?.system)).toBe('Answer briefly.');
  const presetId=await page.evaluate(()=>(window as any).__e2e.presets.find((p:any)=>p.name==='Concise test').id);
  await nav(page,'Try').click();await selectModel(page,'Inference preset','Concise test');await page.getByRole('textbox',{name:'Message',exact:true}).fill('Use this preset');await page.getByRole('button',{name:'Send message'}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.conversations[0]?.preset_id)).toBe(presetId);
  await nav(page,'Settings').click();await expect(page.getByLabel('Name',{exact:true})).toHaveValue('Concise test');
  await page.getByRole('button',{name:'Delete',exact:true}).click();await page.getByRole('alertdialog').getByRole('button',{name:'Cancel',exact:true}).click();await expect(page.getByLabel('Name',{exact:true})).toHaveValue('Concise test');
  await page.getByRole('button',{name:'Delete',exact:true}).click();await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.presets.length)).toBe(1);
});

test('update notice can be dismissed without an install',async({page})=>{
  await boot(page,{availableUpdate:true});await expect(page.getByText('Anchor 1.0.1',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Dismiss update notice'}).click();await expect(page.getByText('Anchor 1.0.1',{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).__e2e.calls.some((c:any)=>c.cmd==='plugin:updater|download_and_install'||c.cmd==='restart_app'))).toBe(false);
});

test('an update needing a newer macOS is announced but never installed',async({page})=>{
  await boot(page,{availableUpdate:true,updateNeedsMacos:true});await expect(page.getByText('needs macOS 15.0 or later.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Update and restart'})).toHaveCount(0);
  await page.getByRole('button',{name:'Dismiss update notice'}).click();await expect(page.getByText('Anchor 1.0.1',{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).__e2e.calls.some((c:any)=>c.cmd==='plugin:updater|download_and_install'||c.cmd==='restart_app'))).toBe(false);
});

test('update failure offers retry and restart occurs only after successful installation response',async({page})=>{
  await boot(page,{availableUpdate:true});await page.getByRole('button',{name:'Update and restart',exact:true}).click();
  await expect(page.getByText('Update failed: fixture package download failed',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).__e2e.calls.some((c:any)=>c.cmd==='restart_app'))).toBe(false);
  await page.evaluate(()=>(window as any).__e2e.updateFail=false);await page.getByRole('button',{name:'Retry',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='restart_app').length)).toBe(1);
});

test('unavailable update endpoint stays silent while the app remains usable',async({page})=>{
  await boot(page,{updateCheckFails:true});await expect(page.getByRole('button',{name:'Update and restart'})).toHaveCount(0);
  await nav(page,'Benchmark').click();await expect(page.getByRole('heading',{name:'Benchmark',exact:true})).toBeVisible();
});

const llamaArch={architecture:'llama',block_count:16,head_count:32,head_count_kv:8,key_length:64,value_length:64};
const verdicts: Record<string,RegExp>={ok:/Fits/i,tight:/Tight/i,partly_cpu:/Partly on (the )?CPU/i,wont_fit:/Won't fit/i};
for(const c of fitVerdicts){
  test('GPU memory limit verdict: '+c.name,async({page})=>{
    await boot(page,{hardware:{memory_bytes:c.memory_bytes,gpu_memory_limit_bytes:c.gpu_memory_limit_bytes},installed:[{size_bytes:c.size_bytes,arch:llamaArch}]});
    await page.getByLabel('Fit context').selectOption(String(c.context));
    const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
    await row.click();
    const inspector=page.getByRole('region',{name:'Memory fit'});
    for(const [tier,label] of Object.entries(verdicts)){
      const headline=new RegExp(label.source+' at ','i');
      if(tier===c.tier){await expect(row).toContainText(label);await expect(inspector).toContainText(headline);}
      else{await expect(row).not.toContainText(label);await expect(inspector).not.toContainText(headline);}
    }
    await page.getByRole('button',{name:/^Fits at /}).click();
    await expect(row).toHaveCount(c.tier==='ok'?1:0);
    // Pickers always judge at the default context.
    if(c.context===4096){
      await nav(page,'Try').click();await page.getByRole('combobox',{name:'Chat model'}).click();
      await expect(page.getByRole('option').filter({hasText:catalog[0].name})).toContainText(verdicts[c.tier]);
    }
  });
}

test('observed memory smaller than the weights is hidden, a plausible one is shown',async({page})=>{
  await boot(page,{installed:[{size_bytes:4*1024**3}],measured:21,residentBytes:220*1024**2});
  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  const inspector=page.getByRole('region',{name:'Model inspector'});
  await expand(inspector.getByRole('region',{name:'Decode speed'}));
  await expect(inspector).toContainText('21.0 tok/s measured');
  await expect(inspector).not.toContainText('observed');
  await page.evaluate(()=>{for(const r of (window as any).__e2e.runs)r.resident_bytes=4.3*1024**3;window.dispatchEvent(new Event('anchor:measurements'));});
  await expect(inspector).toContainText('4.3 GiB observed');
});

test('catalog download sizes are the real ones',async({page})=>{
  await boot(page,{fullCatalog:true});await page.getByRole('tab',{name:'Find',exact:true}).click();
  // The same three anchors as the CLI stage, in GiB.
  for(const [id,size] of [['llama3.2:1b','1.2 GiB'],['qwen3:8b','4.9 GiB'],['command-r:35b','17.4 GiB']]){
    const name=fullCatalog.find((m:any)=>m.id===id).name;
    await page.getByLabel('Filter suggested models').fill(name);
    await page.getByRole('button',{name:'Inspect '+name,exact:true}).click();
    await expect(page.getByRole('region',{name:'Model inspector'}).getByRole('button',{name:'Download · '+size,exact:true})).toBeVisible();
  }
});

test('results from the previous suite are history, labelled legacy',async({page})=>{
  await boot(page,{measured:32});
  await page.evaluate(()=>{const s=(window as any).__e2e;s.runs.push({...s.runs[0],id:'previous-method',suite_version:5,decode_tps_median:999});window.dispatchEvent(new Event('anchor:measurements'));});
  await expect(page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true})).toContainText('32.0 tok/s');
  await nav(page,'Benchmark').click();
  await page.getByText('Run history',{exact:false}).first().click();
  await expect(page.getByText(/^v5 · legacy/)).toHaveCount(1);
  await expect(page.getByText(/^v6 · (?!legacy)/).first()).toBeVisible();
});

// Ollama's rule (server/routes.go): 4K below 23 GiB of GPU memory, 32K below 47 GiB, 256K above.
for(const [limit,shown,other] of [[12713115648,/\b4K\b|4,?096/,/\b32K\b|32,?768/],[32*1024**3,/\b32K\b|32,?768/,/\b4K\b|4,?096/]] as const){
  test('use from other apps names the default context and copies a variant command, GPU limit '+limit,async({page,context})=>{
    await context.grantPermissions(['clipboard-read','clipboard-write']);
    await boot(page,{hardware:{memory_bytes:Math.round(limit/0.74),gpu_memory_limit_bytes:limit}});
    await page.getByLabel('Fit context').selectOption('16384');
    await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
    await page.getByText('Use from other apps',{exact:true}).click();
    const section=page.locator('details').filter({hasText:'Use from other apps'});
    await expect(section).toContainText(/default/i);await expect(section).toContainText(shown);await expect(section).not.toContainText(other);
    const block=section.locator('pre').filter({hasText:'ollama create'});
    await expect(block).toHaveCount(1);
    await block.locator('xpath=ancestor::*[.//button][1]').getByRole('button',{name:/copy/i}).click();
    const command=await page.evaluate(()=>navigator.clipboard.readText());
    // Run what was copied against a stand-in `ollama`; like the real one, it needs a readable Modelfile, not "-".
    expect(command).not.toMatch(/curl|https?:/);
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'anchor-variant-'));
    try{
      fs.writeFileSync(path.join(dir,'ollama'),`#!/bin/sh\n[ "$1" = create ] || exit 2\nshift\nfile=Modelfile\nwhile [ $# -gt 0 ]; do case "$1" in -f|--file) file="$2"; shift 2;; *) echo "NAME $1" >>"${dir}/created"; shift;; esac; done\n[ -e "$file" ] || exit 3\ncat "$file" >>"${dir}/created"\n`,{mode:0o755});
      execFileSync('/bin/sh',['-c',command],{cwd:dir,env:{PATH:dir+':/usr/bin:/bin',HOME:dir,TMPDIR:dir},timeout:10_000});
      const created=fs.readFileSync(path.join(dir,'created'),'utf8');
      expect(created).toMatch(/^PARAMETER num_ctx 16384$/m);
      expect(created).toMatch(new RegExp('^FROM '+catalog[0].id+'$','m'));
      expect(created.match(/^NAME (.+)$/m)?.[1]).not.toBe(catalog[0].id);
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  });
}

test('comparison runs at the selected context and says when an answer was cut off',async({page})=>{
  await boot(page,{stats:{done_reason:'length'}});await nav(page,'Compare').click();
  await page.getByRole('combobox',{name:'Fit context'}).selectOption('16384');
  await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
  await page.getByLabel('Prompt',{exact:true}).fill('A long answer');
  await page.getByRole('button',{name:'Run comparison'}).click();
  await expect(page.getByText(/cut off/i)).toHaveCount(2);
  expect(await page.evaluate(()=>(window as any).__e2e.calls.find((c:any)=>c.cmd==='compare_models').args.numCtx)).toBe(16384);
  await page.evaluate(()=>{(window as any).__e2e.stats.done_reason='stop';});
  await page.getByRole('button',{name:'Run comparison'}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='compare_models').length)).toBe(2);
  await expect(page.getByText('Answer from '+catalog[1].id,{exact:true})).toBeVisible();
  await expect(page.getByText(/cut off/i)).toHaveCount(0);
});

test('missing Ollama keeps the saved library and links to the installer',async({page})=>{
  await boot(page,{missing:'cached'});
  const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
  await expect(row).toBeVisible();
  const install=page.getByRole('link',{name:/install ollama/i});
  await expect(install).toHaveAttribute('href',/^https:\/\/ollama\.com(\/|$)/);
  await install.click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='plugin:opener|open_url').map((c:any)=>new URL(c.args.url).host))).toEqual(['ollama.com']);
  await page.evaluate(()=>{(window as any).__e2e.missing=null;});
  await expect(install).toHaveCount(0,{timeout:10_000});
  await expect(row).toBeVisible();
});

test('missing Ollama with nothing saved still links to the installer',async({page})=>{
  await boot(page,{missing:'empty'});
  await expect(page.getByRole('link',{name:/get ollama/i})).toHaveAttribute('href',/^https:\/\/ollama\.com(\/|$)/);
});

test('a window that opens behind another still learns that Ollama is missing',async({page})=>{
  await page.addInitScript(()=>Object.defineProperty(document,'hidden',{get:()=>true}));
  await boot(page,{missing:'cached'});
  await expect(page.getByRole('link',{name:/install ollama/i})).toBeVisible();
});

test('an installed row describes its size, fit and speed to assistive technology',async({page})=>{
  await boot(page,{measured:132.5});
  const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
  for(const fact of [/1\.0 GiB/,/fits/i,/132\.5 tok\/s/,/measured/i]) await expect(row).toHaveAccessibleDescription(fact);
});

test('Escape closes the inspector, but only after anything open above it',async({page})=>{
  await boot(page);
  const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}),inspector=page.getByRole('region',{name:'Model inspector'});
  await row.click();await expect(inspector).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(inspector).toHaveCount(0);await expect(row).toBeFocused();
  await row.click();await page.getByRole('button',{name:'Remove model',exact:true}).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);await expect(inspector).toBeVisible();
  await page.getByRole('button',{name:'Search or run a command'}).click();
  const search=page.getByRole('textbox',{name:'Command palette search'});await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);await expect(inspector).toBeVisible();
});

test('Storage claims only what Anchor knows about use',async({page})=>{
  const old=new Date(Date.now()-60*86_400_000).toISOString();
  await boot(page,{installed:[{modified_at:old},{modified_at:old}]});await nav(page,'Storage').click();
  const main=page.locator('main:visible');
  await expect(main).toContainText('Not used in Anchor');
  expect(await main.innerText()).not.toMatch(/\bunused\b|\bstale\b/i);
  await page.getByRole('button',{name:/^Select .*\(2\)$/}).click();
  for(const m of catalog.slice(0,2)) await expect(page.getByRole('checkbox',{name:'Select '+m.name})).toBeChecked();
});

/** Every piece of text and icon inside `root` as drawn, after clipping by scrolling or truncating ancestors. */
const drawn=(root:Locator)=>root.evaluate(root=>{
  const items: {text:string;left:number;right:number;top:number;bottom:number;lines:number;clipped:boolean}[]=[];
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT);
  for(let node=walker.nextNode();node;node=walker.nextNode()){
    const icon=node instanceof SVGSVGElement;
    if(!icon&&!(node instanceof Text&&node.data.trim())) continue;
    const range=document.createRange();range.selectNode(node);
    const full=icon?(node as SVGSVGElement).getBoundingClientRect():range.getBoundingClientRect();
    let {left,right,top,bottom}=full;
    for(let el=node.parentElement;el;el=el===root?null:el.parentElement){
      if(getComputedStyle(el).overflowX==='visible') continue;
      const box=el.getBoundingClientRect();left=Math.max(left,box.left);right=Math.min(right,box.right);top=Math.max(top,box.top);bottom=Math.min(bottom,box.bottom);
    }
    if(right-left<=1||bottom-top<=1) continue; // screen-reader-only text
    items.push({text:icon?'<icon>':(node as Text).data.trim(),left,right,top,bottom,clipped:right<full.right-1||left>full.left+1,
      lines:icon?1:new Set(Array.from(range.getClientRects(),r=>Math.round(r.top))).size});
  }
  return items;
});
const collisions=(items:Awaited<ReturnType<typeof drawn>>)=>items.flatMap((a,i)=>items.slice(i+1)
  .filter(b=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1).map(b=>a.text+' × '+b.text));

for(const width of [800,1100,1280,1440]){
  test('model rows keep speed and chevron apart at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});await boot(page,{measured:132.5});
    const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
    for(const state of ['list only','inspector open']){
      const items=await drawn(row);
      expect(collisions(items),state).toEqual([]);
      for(const text of ['132.5 tok/s','measured']) expect(items.find(i=>i.text===text),state+': '+text).toMatchObject({clipped:false,lines:1});
      await row.click();
      if(state==='list only') await toList(page); // below 1200 px the open model hides the row
    }
  });

  test('comparison metrics are whole at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await boot(page,{stats:{eval_count:1536,eval_duration_ns:11.6e9,prompt_eval_count:3584,ttft_ms:4213,total_duration_ns:15.9e9}});
    await nav(page,'Compare').click();
    await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
    await page.getByLabel('Prompt',{exact:true}).fill('Measure');await page.getByRole('button',{name:'Run comparison'}).click();
    const metrics=page.getByText('First token',{exact:true}).locator('xpath=ancestor::*[contains(.,"tok/s") and contains(.,"Total")][1]');
    await expect(metrics).toHaveCount(2);
    for(const pane of await metrics.all()){
      const items=await drawn(pane);
      expect(collisions(items)).toEqual([]);
      for(const text of ['132.4 tok/s','4213 ms','16 s']) expect(items.find(i=>i.text===text),text).toMatchObject({clipped:false,lines:1});
    }
    // One line, except where two answers share a narrow window.
    if(width!==1100) expect((await metrics.first().boundingBox())!.height).toBeLessThan(24);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });

  test('every picker row shows which model it is at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    const variants=['qwen2.5-coder:7b-instruct-q4_K_M','qwen2.5-coder:7b-instruct-q8_0'].map(id=>({id,name:id}));
    await boot(page,{fullCatalog:true,installed:[{},{},...variants]});
    const names=new Set([...fullCatalog,...variants].flatMap((m:any)=>[m.id,m.name]));
    for(const [tool,picker] of [['Try','Chat model'],['Compare','Model A model'],['Benchmark','Benchmark model']]){
      await nav(page,tool).click();await page.getByRole('combobox',{name:picker}).click();
      await expect(page.getByRole('listbox').getByRole('option').first()).toBeVisible();
      const unreadable=[];
      for(const option of await page.getByRole('listbox').getByRole('option').all()){
        const items=await drawn(option);
        if(!items.some(i=>names.has(i.text)&&!i.clipped)) unreadable.push(items.map(i=>i.text).join(' '));
      }
      expect(unreadable,picker).toEqual([]);
      await page.keyboard.press('Escape');
    }
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('tool-call check runs, stops, survives navigation and explains every miss at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{noTools:catalog[1].id});
    const inspect=async(i:number)=>{await toList(page);await page.getByRole('button',{name:'Inspect '+catalog[i].name,exact:true}).click();};
    await inspect(0);
    const section=page.getByRole('region',{name:'Model inspector'}).getByRole('region',{name:'Tool calls'});
    await expand(section);
    await expect(section).toContainText('50 fixed questions');
    await hold(page,true);
    await section.getByRole('button',{name:'Check tool calls',exact:true}).click();
    await expect(section).toContainText(/Question \d+ of 50/);
    await section.getByRole('button',{name:'Stop',exact:true}).click();
    await expect(section.getByRole('button',{name:'Check tool calls',exact:true})).toBeEnabled();
    await expect(section.getByRole('table')).toHaveCount(0);

    await section.getByRole('button',{name:'Check tool calls',exact:true}).click();
    await nav(page,'Settings').click();
    const activity=page.getByRole('status',{name:'Activity'});
    await expect(activity).toContainText('Checking tool calls on '+catalog[0].id);
    await hold(page,false);
    await expect(activity).toHaveCount(0);
    await nav(page,'Explore').click();
    await expect(section).toContainText('47 of 50 right on this Mac, with this build.');
    await expect(section.getByRole('row',{name:'One tool 19 1 0'})).toBeVisible();
    await expect(section.getByRole('row',{name:'Several tools 19 0 1'})).toBeVisible();
    await expect(section.getByRole('row',{name:'No tool fits 9 0 1'})).toBeVisible();
    await section.getByText('See all 3 misses',{exact:true}).click();
    await expect(section).toContainText('number_analysis_prime_factors(number="123456")');
    await expect(section).toContainText('The capital of Brazil is Brasília.');
    await expect(section).toContainText('stock_ticker(company_name="FIFA"');
    expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await section.screenshot({path:test.info().outputPath('tool-check-'+width+'-'+theme+'.png')});
    await page.screenshot({path:test.info().outputPath('tool-check-page-'+width+'-'+theme+'.png')});

    // A model without tool support says so instead of scoring zero.
    await inspect(1);
    await section.getByRole('button',{name:'Check tool calls',exact:true}).click();
    await expect(section.getByRole('alert')).toContainText("can't be given tools");
    await expect(section.getByRole('table')).toHaveCount(0);
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('one click makes a larger-context copy that shares weights and is never overwritten at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    // The narrow run is a Mac too small for the model; noTools also marks the model the fixture refuses to copy.
    await boot(page,{noTools:catalog[1].id,...(width===800?{hardware:{memory_bytes:2*1024**3,gpu_memory_limit_bytes:null}}:{})});
    const total=page.locator('main:visible').getByText('On disk').first().locator('..');
    await expect(total).toContainText('3.0 GiB');
    await page.getByLabel('Fit context').selectOption('32768');
    const inspector=page.getByRole('region',{name:'Model inspector'});
    const open=async(name:string)=>{await toList(page);await page.getByRole('button',{name:'Inspect '+name,exact:true}).click();await inspector.getByText('Use from other apps',{exact:true}).click();};
    const group=inspector.getByRole('group',{name:'Larger context copy'});
    const copy=catalog[0].id+'-32k';
    await open(catalog[0].name);
    await expect(group.getByText(/won't fit/)).toHaveCount(width===800?1:0);
    await hold(page,true);
    await group.getByRole('button',{name:'Create '+copy,exact:true}).click();
    await expect(group.getByRole('button',{name:'Creating…'})).toBeDisabled();
    await hold(page,false);
    await expect(group.getByRole('status')).toHaveText("Created. It shares "+catalog[0].id+"'s weights, so it takes almost no extra disk space.");
    await expect(group).toContainText(copy);
    await expect(group.getByRole('button',{name:'Copy',exact:true})).toBeVisible();
    await expect(inspector).toContainText('ollama create '+copy);
    expect(await page.evaluate(()=>(window as any).__e2e.calls.find((c:any)=>c.cmd==='create_context_copy').args)).toEqual({from:catalog[0].id,name:copy,numCtx:32768});
    await expect(page.getByRole('button',{name:'Inspect '+copy,exact:true,includeHidden:true})).toHaveCount(1);
    await expect(total).toContainText('3.0 GiB');
    expect(await group.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await group.screenshot({path:test.info().outputPath('context-copy-'+width+'-'+theme+'.png')});
    await page.screenshot({path:test.info().outputPath('context-copy-page-'+width+'-'+theme+'.png')});

    await toList(page);
    await expect(page.getByRole('button',{name:'Inspect '+copy,exact:true})).toBeVisible();

    // Asking again for a taken name changes nothing, and is only ready when the context matches.
    await open(catalog[1].name);await open(catalog[0].name);
    await group.getByRole('button',{name:'Create '+copy,exact:true}).click();
    await expect(group.getByRole('status')).toContainText('already exists with 32K of context, so it is ready');
    await page.evaluate(id=>{(window as any).__e2e.models.find((m:any)=>m.id===id).num_ctx=8192;},copy);
    await open(catalog[1].name);await open(catalog[0].name);
    await group.getByRole('button',{name:'Create '+copy,exact:true}).click();
    await expect(group.getByRole('status')).toContainText('already exists with 8K of context. Nothing was changed.');
    await expect(group.getByRole('button',{name:'Copy',exact:true})).toHaveCount(0);

    await open(catalog[1].name);
    await group.getByRole('button',{name:'Create '+catalog[1].id+'-32k',exact:true}).click();
    await expect(group.getByRole('alert')).toContainText('unsupported architecture');
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('long prompts are measured at the sizes that fit, with Stop and navigation at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{installed:[{size_bytes:10*1024**3,arch:llamaArch},{context_tokens:16384,arch:llamaArch}]});
    const inspect=async(i:number)=>{await toList(page);await page.getByRole('button',{name:'Inspect '+catalog[i].name,exact:true}).click();};
    const asked=()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='measure_prompt_wait').map((c:any)=>c.args.sizes));
    await inspect(0);
    const section=page.getByRole('region',{name:'Model inspector'}).getByRole('region',{name:'Long prompts'});
    await expand(section);
    await expect(section).toContainText('at 4K, 16K.');
    await expect(section).toContainText('Left out, not enough GPU memory: 32K.');
    await hold(page,4096);
    await section.getByRole('button',{name:'Check long prompts',exact:true}).click();
    await expect(section).toContainText('Measuring 4K');
    await hold(page,16384);
    await expect(section).toContainText('Measuring 16K');
    await section.getByRole('button',{name:'Stop',exact:true}).click();
    await expect(section.getByRole('button',{name:'Check long prompts',exact:true})).toBeEnabled();
    await expect(section.getByRole('table')).toHaveCount(0);

    await section.getByRole('button',{name:'Check long prompts',exact:true}).click();
    await nav(page,'Settings').click();
    const activity=page.getByRole('status',{name:'Activity'});
    await expect(activity).toContainText('Measuring long prompts on '+catalog[0].id);
    await expect(activity.getByRole('button',{name:'Stop measuring',exact:true})).toBeVisible();
    await hold(page,false);
    await expect(activity).toHaveCount(0);
    await nav(page,'Explore').click();
    expect(await asked()).toEqual([[4096,16384],[4096,16384]]);
    await expect(section.getByRole('row',{name:'4K 3,277 4.5 s 0.4 s'})).toBeVisible();
    await expect(section.getByRole('row',{name:'16K 13,107 18.0 s 0.4 s'})).toBeVisible();
    await expect(section).toContainText('For this Mac, this build and Ollama 0.12.');
    await expect(section).not.toContainText('check again');
    await expect(section).not.toContainText('reused little');
    expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await section.screenshot({path:test.info().outputPath('prompt-wait-'+width+'-'+theme+'.png')});
    await page.screenshot({path:test.info().outputPath('prompt-wait-page-'+width+'-'+theme+'.png')});

    // Sizes over the model's own limit aren't offered, and one failed size keeps the other.
    await inspect(1);
    await expand(section);
    await expect(section).toContainText('at 4K, 16K.');
    await expect(section).not.toContainText('32K');
    await section.getByRole('button',{name:'Check long prompts',exact:true}).click();
    await expect(section.getByRole('row',{name:'4K 3,277 4.5 s 4.5 s'})).toBeVisible();
    await expect(section.getByRole('row')).toHaveCount(2);
    await expect(section.getByRole('alert')).toContainText('16K: Ollama reused 500 tokens');
    await expect(section).toContainText('At 4K the next turn reused little of the earlier text');
    await expect(section).toContainText('Ollama is now 0.12, so check again.');
    expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await section.screenshot({path:test.info().outputPath('prompt-wait-failed-'+width+'-'+theme+'.png')});

    // Each model shows its own saved result, and one that was updated reads as not measured.
    await inspect(0);await expand(section);
    await expect(section.getByRole('row',{name:'16K 13,107 18.0 s 0.4 s'})).toBeVisible();
    await page.evaluate(()=>{(window as any).__e2e.promptWaits={};});
    await inspect(1);await expand(section);
    await expect(section.getByRole('button',{name:'Check long prompts',exact:true})).toBeEnabled();
    await expect(section.getByRole('table')).toHaveCount(0);
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('installed table shows saved checks, sorts by them and drops them when narrow at '+width,async({page})=>{
    await page.setViewportSize({width:1440,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    // The third model is never checked, so it stays last in both sorts.
    await boot(page,{installed:[{arch:llamaArch},{arch:llamaArch},{id:'unchecked:1b',name:'unchecked:1b'}]});
    await page.evaluate(([a,b])=>{
      const state=(window as any).__e2e;
      const check=(model:string,right:number)=>({model,digest:model,question_set:'test',ollama_version:'0.12',finished_ms:1,answers:Array.from({length:50},(_,i)=>({id:'q'+i,kind:'one',outcome:i<right?'right':'wrong',prompt:'Request '+i,tools:[],reason:'Wrong',expected:null,calls:[],text:''}))});
      const wait=(model:string,ms:number)=>({model,digest:model,ollama_version:'0.12',finished_ms:1,failed:[],sizes:[4096,16384].map(n=>({num_ctx:n,prompt_tokens:n*0.8,first_ms:n===4096?ms/4:ms,next_ms:420,next_reused_tokens:null}))});
      state.toolChecks={[a]:check(a,15),[b]:check(b,48)};
      state.promptWaits={[a]:wait(a,18000),[b]:wait(b,39000)};
    },[catalog[0].id,catalog[1].id]);
    await page.getByRole('button',{name:'Refresh installed models'}).click();
    const list=page.getByLabel('Installed model list'),row=(name:string)=>list.getByRole('button',{name:'Inspect '+name,exact:true});
    const names=()=>list.getByRole('button',{name:/^Inspect /}).evaluateAll(els=>els.map(el=>el.getAttribute('aria-label')!.slice(8)));
    const [first,second]=[catalog[0].name,catalog[1].name];
    await expect(row(first)).toHaveAccessibleDescription(/15\/50.*18\.0 s/);
    await expect(row('unchecked:1b').getByTitle('Not checked yet')).toHaveCount(2);
    await expect(row(first).getByTitle('4K: 4.5 s first token, 0.4 s next turn')).toContainText('18.0 s');
    const before=await names();
    const tools=list.getByRole('button',{name:'Sort by tool calls, most right first'}),waits=list.getByRole('button',{name:'Sort by wait at 16K, shortest first'});
    await tools.click();
    expect(await names()).toEqual([second,first,'unchecked:1b']);
    await waits.click();
    await expect(tools).toHaveAttribute('aria-pressed','false');
    expect(await names()).toEqual([first,second,'unchecked:1b']);
    await waits.click();expect(await names()).toEqual(before);
    await page.setViewportSize({width,height:900});
    await expect(row(first).getByText('15/50')).toBeVisible({visible:width===1440});
    await expect(waits).toBeVisible({visible:width===1440});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(await list.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await list.screenshot({path:test.info().outputPath('model-checks-'+width+'-'+theme+'.png')});

    // An older Ollama is flagged, and an updated model says so instead of looking unchecked.
    await page.setViewportSize({width:1440,height:900});
    await page.evaluate(([a,b])=>{
      const state=(window as any).__e2e;
      state.toolChecks[a].ollama_version='0.11';state.promptWaits[a].ollama_version='0.11';
      delete state.toolChecks[b];delete state.promptWaits[b];
      state.outdated={[b]:{tool_check_outdated:true,prompt_wait_outdated:true}};
    },[catalog[0].id,catalog[1].id]);
    await page.getByRole('button',{name:'Refresh installed models'}).click();
    const updated='This model has been updated since it was last checked.';
    await expect(row(first).getByText('stale',{exact:true})).toHaveCount(2); // decode is not measured here
    await expect(row(second).getByTitle(updated)).toHaveCount(2);
    await list.screenshot({path:test.info().outputPath('model-checks-stale-'+width+'-'+theme+'.png')});
    await page.setViewportSize({width,height:900});
    const inspector=page.getByRole('region',{name:'Model inspector'});
    const tool=inspector.getByRole('region',{name:'Tool calls'}),long=inspector.getByRole('region',{name:'Long prompts'});
    await row(first).click();await expand(tool);await expand(long);
    await expect(tool).toContainText('Ollama is now 0.12, so check again.');
    await expect(long).toContainText('Ollama is now 0.12, so check again.');
    await toList(page);await row(second).click();
    for(const check of [tool,long]) await expect(check).toContainText('Out of date');
    await expand(tool);await expand(long);
    await expect(tool).toContainText(updated);
    await expect(long).toContainText(updated);
    await expect(tool.getByRole('button',{name:'Check tool calls',exact:true})).toBeEnabled();
    await expect(long.getByRole('button',{name:'Check long prompts',exact:true})).toBeEnabled();
    expect(await page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='check_tools'||c.cmd==='measure_prompt_wait').length),'nothing reruns by itself').toBe(0);
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('early-rules check runs, stops, survives navigation and lists the misses at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
    const section=page.getByRole('region',{name:'Model inspector'}).getByRole('region',{name:'Early rules'});
    const start=section.getByRole('button',{name:'Check early rules',exact:true});
    await expand(section);
    await expect(section).toContainText('This gives 10 rules at the start');
    await hold(page,true);
    await start.click();
    await expect(section).toContainText(/Question \d+ of 30/);
    await section.getByRole('button',{name:'Stop',exact:true}).click();
    await expect(start).toBeEnabled();
    await expect(section.getByRole('table')).toHaveCount(0);

    await start.click();
    await nav(page,'Settings').click();
    const activity=page.getByRole('status',{name:'Activity'});
    await expect(activity).toContainText('Checking early rules on '+catalog[0].id);
    await hold(page,false);
    await expect(activity).toHaveCount(0);
    await nav(page,'Explore').click();
    await expect(section.getByRole('row',{name:'1K tokens 10 of 10'})).toBeVisible();
    await expect(section.getByRole('row',{name:'6K tokens 10 of 10'})).toBeVisible();
    await expect(section.getByRole('row',{name:'13K tokens 9 of 10'})).toBeVisible();
    await expect(section).toContainText('so check again');
    await section.getByText('See the miss',{exact:true}).click();
    await expect(section).toContainText('People landed on July 20, 1969.');
    expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await section.screenshot({path:test.info().outputPath('rule-check-'+width+'-'+theme+'.png')});
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('context that fits, load time, long-chat speed and small speed changes at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    // 10 GiB of weights leaves room under the GPU limit up to 16K; the second model has a 16K limit.
    await boot(page,{measurements:true,installed:[{size_bytes:10*1024**3,arch:llamaArch},{size_bytes:1024**3,context_tokens:16384,arch:llamaArch}]});
    const inspector=page.getByRole('region',{name:'Model inspector'});
    const inspect=async(i:number)=>{await toList(page);await page.getByRole('button',{name:'Inspect '+catalog[i].name,exact:true}).click();};
    const fit=inspector.getByRole('region',{name:'Memory fit'});
    await inspect(1);
    await expect(fit).toContainText('Runs fully on the GPU up to its 16K limit.');
    await inspect(0);
    await expect(fit).toContainText('Runs fully on the GPU up to 16K.');
    await expect(page.getByLabel('Installed model list').getByTitle('Runs fully on the GPU up to 16K.')).toHaveCount(1);

    await expect(inspector.getByText('Load time',{exact:true})).toHaveCount(0);
    await expand(inspector.getByRole('region',{name:'Decode speed'}));
    await inspector.getByRole('button',{name:'Check decode speed',exact:true}).click();
    await expect(inspector.getByText('Load time',{exact:true})).toBeVisible();
    await expect(inspector).toContainText('2.0 s');

    const change=(prev:number)=>page.evaluate(prev=>{const r=(window as any).__e2e.runs.at(-1);Object.assign(r,{load_ms:2400,prev_decode_tps_median:prev,prev_ollama_version:'0.10'});window.dispatchEvent(new Event('anchor:measurements'));},prev);
    await change(19);
    await expect(inspector).toContainText('2.4 s');
    await expect(inspector).toContainText('About the same as on Ollama 0.10');
    await expect(inspector).not.toContainText('% vs Ollama');
    await change(30);
    await expect(inspector).toContainText('-30% vs Ollama 0.10');
    // A stored run without a load time shows none.
    await page.evaluate(()=>{(window as any).__e2e.runs.at(-1).load_ms=null;window.dispatchEvent(new Event('anchor:measurements'));});
    await expect(inspector.getByText('Load time',{exact:true})).toHaveCount(0);

    const long=inspector.getByRole('region',{name:'Long prompts'});
    await long.getByRole('button',{name:'Check long prompts',exact:true}).click();
    await expand(long);
    await expect(long.getByRole('columnheader',{name:'Decode speed'})).toBeVisible();
    await expect(long.getByRole('row',{name:'16K 13,107 18.0 s 0.4 s 24.0'})).toBeVisible();
    expect(await long.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await inspector.screenshot({path:test.info().outputPath('fits-up-to-'+width+'-'+theme+'.png')});

    await nav(page,'Benchmark').click();
    await page.getByRole('button',{name:'Run suite',exact:true}).click();
    await expect(page.getByRole('region',{name:'Benchmark status'})).toContainText(/Load \d+\.\d s/);
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('new library models that fit are mentioned, opened in Find and dismissed for good at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    // An earlier check saw only the old model.
    await page.addInitScript(theme=>{
      localStorage.setItem('anchor.theme',theme);
      if(!localStorage.getItem('anchor.newModels'))localStorage.setItem('anchor.newModels',JSON.stringify({seen:['old-8b'],listed:1}));
    },theme);
    // The fixture reads a name's size from its suffix.
    const entry=(name:string,capabilities:string[]=[])=>({name,description:'New '+name,capabilities,sizes:[name.split('-')[1]],pulls:1,tag_count:1,updated:'today'});
    const library=[entry('old-8b'),entry('qwen4-9b'),entry('tiny5-2b'),entry('huge-400b'),entry('embed-1b',['embedding'])];
    await boot(page,{library});
    const notice=page.getByRole('status',{name:'New models'});
    await expect(notice).toContainText("2 new models in Ollama's library fit this Mac.");
    await notice.getByRole('button',{name:'See them'}).click();
    await expect(notice.getByRole('listitem')).toHaveText(['qwen4-9b:9b','tiny5-2b:2b']);
    await page.screenshot({path:test.info().outputPath('new-models-'+width+'-'+theme+'.png')});
    await notice.getByRole('button',{name:'Dismiss'}).click();
    await expect(notice).toHaveCount(0);

    // A day later only the next new model is mentioned.
    const later=async(list:any[])=>{
      await nav(page,'Settings').click();
      await page.evaluate(list=>{
        (window as any).__e2e.library=list;
        localStorage.setItem('anchor.newModels',JSON.stringify({...JSON.parse(localStorage.getItem('anchor.newModels')!),checkedMs:0}));
      },list);
      await nav(page,'Explore').click();
    };
    // A much shorter list means the page changed, so it is ignored.
    await later([entry('odd-3b')]);
    await expect.poll(()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='list_library').length)).toBe(2);
    await expect(notice).toHaveCount(0);
    expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('anchor.newModels')!).seen)).not.toContain('odd-3b');
    await later([...library,entry('next-7b')]);
    await expect(notice).toContainText("New in Ollama's library: next-7b:7b fits this Mac.");
    await notice.getByRole('button',{name:'See it'}).click();
    await expect(page.getByRole('region',{name:'Model inspector'})).toContainText('next-7b:7b');
    await toList(page);
    await expect(page.getByRole('tab',{name:'Find'})).toHaveAttribute('aria-selected','true');

    // Off: no line and no reading of the library.
    await nav(page,'Settings').click();
    await page.getByRole('button',{name:'Privacy & sharing'}).click();
    const toggle=page.getByRole('switch',{name:'Check for new models once a day'});
    await expect(toggle).toBeChecked();
    await toggle.uncheck();
    await page.screenshot({path:test.info().outputPath('new-models-setting-'+width+'-'+theme+'.png')});
    const reads=()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='list_library').length);
    const before=await reads();
    await later([...library,entry('next-7b'),entry('last-7b')]);
    await page.getByRole('tab',{name:/Installed/}).click();
    await expect(page.getByLabel('Installed model list')).toBeVisible();
    await expect(notice).toHaveCount(0);
    expect(await reads()).toBe(before);
  });
}

test('the first look at the library only records it',async({page})=>{
  await boot(page);
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('anchor.newModels')??'{}').seen)).toEqual(['fixture-library']);
  await expect(page.getByRole('status',{name:'New models'})).toHaveCount(0);
});

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('a small loaded context and a cut prompt are explained where the model is at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    const [first,second]=[catalog[0],catalog[1]],shot=(name:string)=>({path:test.info().outputPath(name+'-'+width+'-'+theme+'.png')});
    // The first model loads itself with 32K, like a larger-context copy. The second has no more to give than its 4K.
    await boot(page,{installed:[{num_ctx:32768},{context_tokens:4096}],stats:{prompt_eval_count:4096,prompt_eval_cached_count:0}});
    // Coming back to the window polls at once, which saves waiting for the next turn.
    const poll=()=>page.evaluate(()=>{document.dispatchEvent(new Event('visibilitychange'));});
    const loaded=async(...ids:string[])=>{await page.evaluate(ids=>{(window as any).__e2e.running=ids.map(name=>({name,digest:null,size:2*1024**3,size_vram:null,context_length:4096}));},ids);await poll();};
    const cut=async(minutesAgo:number)=>{await page.evaluate(m=>{(window as any).__e2e.cuts=[{at:new Date(Date.now()-m*60_000).toISOString(),prompt_tokens:9120,kept_tokens:4096}];},minutesAgo);await poll();};
    const pill=page.getByRole('button',{name:/^\d loaded/}),popover=page.getByRole('dialog',{name:'Models in memory'});
    const notice=popover.getByRole('status',{name:'Cut prompt'}),inspector=page.getByRole('region',{name:'Model inspector'});
    const warning='Loaded with 4K of context. Longer prompts are cut without an error.';
    await expect(pill).toBeDisabled();
    await loaded(first.id,second.id);
    await expect(pill).toContainText('2 loaded');
    await pill.click();
    await expect(popover.getByText(warning)).toHaveCount(1);
    await expect(popover.getByText('Loaded with 4K of context.',{exact:true}),'nothing larger to offer').toHaveCount(1);

    // With two models loaded the log can't say which one it was.
    await cut(0);
    await expect(notice).toContainText(/^Ollama cut a prompt from 9,120 to 4,096 tokens at \d\d:\d\d\./);
    await expect(notice.getByRole('button',{name:'Use a larger context'})).toHaveCount(0);
    await expect(pill).toContainText('prompt cut');
    await notice.getByRole('button',{name:'Dismiss'}).click();
    await expect(notice).toHaveCount(0);
    await expect(pill).not.toContainText('prompt cut');

    // An old cut is not pinned on the model that happens to be loaded now; a fresh one is.
    await loaded(first.id);
    await expect(pill).toContainText('1 loaded');
    await cut(30);
    await expect(notice).toContainText('Ollama cut a prompt from');
    await cut(0);
    await expect(notice).toContainText('Ollama cut a prompt for '+first.id+' from 9,120 to 4,096 tokens');
    await expect(popover.getByRole('button',{name:'Use a larger context'}),'one link, not one per line').toHaveCount(1);
    await expect(popover.getByText(warning)).toHaveCount(1);
    expect(await popover.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot(shot('prompt-cut-popover'));
    await nav(page,'Settings').click();
    await pill.click();
    await notice.getByRole('button',{name:'Use a larger context'}).click();
    await expect(popover).toHaveCount(0);
    const section=inspector.getByRole('region',{name:'Loaded context'});
    await expect(section).toContainText(warning);
    await expect(section).toContainText('Ollama cut a prompt from 9,120 to 4,096 tokens');
    // This model already asks for 32K, so another copy would be loaded with 4K too.
    await expect(section).toContainText('This model is set to 32K, so the app asked for less.');
    await expect(section.getByRole('button',{name:/^Create /})).toHaveCount(0);
    expect(await inspector.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await section.screenshot(shot('prompt-cut-inspector'));
    await section.getByRole('button',{name:'Dismiss'}).click();
    await expect(pill).not.toContainText('prompt cut');

    // A model that sets its own context says so, and offers a copy only at other sizes.
    await page.getByLabel('Fit context').selectOption('32768');
    await inspector.getByText('Use from other apps',{exact:true}).click();
    const apps=inspector.locator('details').filter({hasText:'Use from other apps'});
    await expect(apps).toContainText('Loads with 32K in other apps.');
    await expect(apps).not.toContainText("Ollama's default context");
    await expect(apps.getByRole('button',{name:/^Create /})).toHaveCount(0);
    await expect(apps).not.toContainText('ollama create');
    await apps.screenshot(shot('own-context'));
    await page.getByLabel('Fit context').selectOption('16384');
    await expect(apps.getByRole('button',{name:'Create '+first.id+'-16k',exact:true})).toBeVisible();

    // In Try, the log's count is used when it matches the reply, and the word count when there is no log line.
    await inspector.getByRole('button',{name:'Try model',exact:true}).click();
    const ask=async(text:string)=>{await page.getByRole('textbox',{name:'Message'}).fill(text);await page.getByRole('button',{name:'Send message'}).click();};
    const answers=page.getByText('A useful local answer.');
    await ask('Short question');
    await expect(answers).toHaveCount(1);
    await expect(page.getByRole('button',{name:'Regenerate'})).toBeVisible();
    await expect(page.getByText(/tokens of this chat|cut this prompt/)).toHaveCount(0);
    await page.evaluate(()=>{const s=(window as any).__e2e,chat=s.messages[s.conversations[0].id];s.cuts=[{at:new Date(chat[0].created_ms).toISOString(),prompt_tokens:9120,kept_tokens:4096}];});
    await poll();
    await expect(page.getByText("Ollama cut this prompt from 9,120 to 4,096 tokens to fit the context, so the model didn't see all of it.")).toBeVisible();
    await page.getByRole('button',{name:'New chat',exact:true}).click();
    await ask('word '.repeat(5000).trim());
    const note=page.getByText('Ollama read only 4,096 tokens of this chat, so part of it was cut to fit the context.');
    await expect(note).toBeVisible();
    await note.scrollIntoViewIfNeeded();
    await page.screenshot(shot('prompt-cut-try'));
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('first run goes from no Ollama to a first answer at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{fullCatalog:true,empty:true,missing:'empty'});
    const steps=page.getByRole('list',{name:'Get started'}),current=steps.locator('[aria-current=step]');
    const shot=(name:string)=>page.screenshot({path:test.info().outputPath('first-run-'+name+'-'+width+'-'+theme+'.png')});
    await expect(current).toContainText('Ollama');
    await expect(current.getByRole('link',{name:'Get Ollama',exact:true})).toHaveAttribute('href','https://ollama.com/download');
    await expect(steps.getByRole('button',{name:/^Download /})).toHaveCount(0);
    await shot('ollama');

    // Installing Ollama finishes the first step without pressing anything.
    await page.evaluate(()=>{(window as any).__e2e.missing=null;});
    const pick=(name:string)=>current.getByRole('listitem',{name,exact:true});
    await expect(pick('Qwen 3.5 9B')).toContainText('A good place to start',{timeout:15_000});
    await expect(pick('Qwen 3.5 9B')).toContainText('Fits at 8K');
    await expect(pick('Gemma 4 E4B')).toContainText('Faster');
    await expect(current).toContainText('Picks checked December 2026');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await shot('model');
    await current.getByRole('button',{name:'Documents',exact:true}).click();
    await expect(pick('Gemma 4 E4B')).toHaveCount(0);
    await expect(pick('Qwen 3.5 4B')).toContainText('Fits at 32K');
    await hold(page,true);
    await pick('Qwen 3.5 4B').getByRole('button',{name:'Download Qwen 3.5 4B',exact:true}).click();
    await expect(pick('Qwen 3.5 4B').getByRole('button',{name:'Cancel download',exact:true})).toBeVisible();
    await hold(page,false);

    const ask=current.getByRole('button',{name:'Ask it something',exact:true});
    await expect(ask).toBeVisible();
    await expect(page.getByRole('button',{name:'Inspect Qwen 3.5 4B',exact:true})).toBeVisible();
    await shot('answer');
    await ask.click();
    await expect(page.getByRole('combobox',{name:'Chat model'})).toContainText('Qwen 3.5 4B');
    await expect(page.getByRole('combobox',{name:'Inference preset'})).toContainText('32K context');
    await expect(page.getByRole('textbox',{name:'Message',exact:true})).toBeFocused();
    await nav(page,'Explore').click();
    await expect(page.getByRole('button',{name:'Inspect Qwen 3.5 4B',exact:true})).toBeVisible();
    await expect(steps).toHaveCount(0);
  });

  test('Find opens with picks, offers Try once installed and leaves out models that cannot chat at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{fullCatalog:true,installed:[{id:'nomic-embed-text',name:'Nomic Embed Text'},{id:'fixture-library:8b',name:'fixture-library:8b'}]});
    await expect(page.getByRole('button',{name:'Inspect fixture-library:8b',exact:true})).toBeVisible();
    await expect(page.getByRole('list',{name:'Get started'})).toHaveCount(0);
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await expect(page.getByRole('heading',{name:'All suggested models',exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Inspect Llama 3.1 8B',exact:true})).toBeVisible();
    for(const m of fullCatalog.filter((m:any)=>m.capabilities.includes('embedding'))) await expect(page.getByRole('button',{name:'Inspect '+m.name,exact:true})).toHaveCount(0);

    const picks=page.getByRole('region',{name:'What do you want it for?'}),fast=picks.getByRole('listitem',{name:'Gemma 4 E4B',exact:true});
    await fast.getByRole('button',{name:'Download Gemma 4 E4B',exact:true}).click();
    await expect(fast).toContainText('Installed');
    await picks.screenshot({path:test.info().outputPath('model-picks-'+width+'-'+theme+'.png')});
    // The same model in the full list offers it too, at the context picked in the header.
    await page.locator('.row-item').filter({has:page.getByRole('button',{name:'Inspect Gemma 4 E4B',exact:true})}).getByRole('button',{name:'Try Gemma 4 E4B',exact:true}).click();
    const message=page.getByRole('textbox',{name:'Message',exact:true});
    await expect(message).toBeFocused();
    await expect(page.getByRole('combobox',{name:'Inference preset'})).toContainText('4K context');
    await page.getByRole('combobox',{name:'Chat model'}).click();
    await expect(page.getByRole('option').filter({hasText:'Gemma 4 E4B'})).toHaveCount(1);
    await expect(page.getByRole('option').filter({hasText:'Nomic Embed Text'})).toHaveCount(0);
    await page.keyboard.press('Escape');

    await nav(page,'Explore').click();
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    await page.getByRole('button',{name:/^fixture-library/}).click();
    await page.getByRole('dialog').getByRole('button',{name:'Try fixture-library:8b',exact:true}).click();
    await expect(message).toBeFocused();
    await expect(page.getByRole('combobox',{name:'Chat model'})).toContainText('fixture-library:8b');
  });
}

// GPU limits are the lower share of memory macOS gives each size.
for (const [gib,gpu,expected] of [
  [8,2/3,{Chat:['Qwen 3.5 4B','Ministral 3 3B'],Code:['Qwen 3.5 4B'],Documents:['Qwen 3.5 4B']}],
  [16,2/3,{Chat:['Qwen 3.5 9B','Gemma 4 E4B'],Code:['Qwen 3.5 9B','Qwen 3.5 4B'],Documents:['Qwen 3.5 9B','Qwen 3.5 4B']}],
  [32,2/3,{Chat:['Qwen 3.5 9B','Gemma 4 E4B','Qwen 3.8 27B'],Code:['Qwen 3.5 9B','Qwen 3.5 4B','Qwen 3.8 27B'],Documents:['Qwen 3.5 9B','Qwen 3.5 4B','Qwen 3.8 27B']}],
  [64,3/4,{Chat:['Qwen 3.8 27B','Gemma 4 26B A4B'],Code:['Qwen 3.8 27B','Qwen 3.6 35B A3B'],Documents:['Qwen 3.8 27B','Qwen 3.6 35B A3B']}],
] as [number,number,Record<string,string[]>][]) test('every use has picks that fit a '+gib+' GB Mac',async({page})=>{
  await boot(page,{fullCatalog:true,hardware:{memory_bytes:gib*1024**3,gpu_memory_limit_bytes:Math.round(gib*gpu*1024**3)}});
  await page.getByRole('tab',{name:'Find',exact:true}).click();
  const picks=page.getByRole('region',{name:'What do you want it for?'});
  const labels=['A good place to start','Faster','Stronger, less memory to spare'];
  for(const [use,names] of Object.entries(expected)){
    await picks.getByRole('button',{name:use,exact:true}).click();
    await expect(picks.getByRole('listitem')).toHaveCount(names.length);
    for(const [i,name] of names.entries()){
      const row=picks.getByRole('listitem').nth(i);
      await expect(row.getByRole('heading')).toHaveText(name);
      await expect(row).toContainText(labels[i]);
      await expect(row).toContainText(/Fits at|Tight at/);
    }
  }
});

test('a failed pick can be downloaded again',async({page})=>{
  await boot(page,{fullCatalog:true,empty:true,failDownload:true});
  const start=page.getByRole('listitem',{name:'Qwen 3.5 9B',exact:true});
  await start.getByRole('button',{name:'Download Qwen 3.5 9B',exact:true}).click();
  await expect(start.getByRole('alert')).toContainText('connection lost');
  await expect(start.getByRole('button',{name:'Download Qwen 3.5 9B',exact:true})).toBeEnabled();
});

test('picks say so when nothing fits',async({page})=>{
  await boot(page,{fullCatalog:true,hardware:{memory_bytes:4*1024**3,gpu_memory_limit_bytes:2*1024**3}});
  await page.getByRole('tab',{name:'Find',exact:true}).click();
  await expect(page.getByRole('region',{name:'What do you want it for?'})).toContainText('No chat pick fits this Mac at 8K of context.');
});

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('a Hugging Face repo lists its versions with fit, downloads and installs at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    const asked=()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd.startsWith('hugging_face')).map((c:any)=>[c.cmd,c.args]));
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Hugging Face',exact:true}).click();
    const box=page.getByLabel('Search Hugging Face or paste a link');
    await box.fill('acme/private');
    expect(await asked(),'nothing is sent while typing').toEqual([['hugging_face_models',{query:''}]]);
    await box.press('Enter');
    await expect(page.getByRole('alert')).toHaveText("Anchor can't open this repo. It may be private or need you to accept its terms on Hugging Face.");

    const link='https://huggingface.co/acme/Acme-7B-Instruct-GGUF/blob/main/Acme-7B-Instruct-Q8_0.gguf';
    await box.fill(link);
    await page.getByRole('button',{name:'Search',exact:true}).click();
    const list=page.getByRole('region',{name:'Hugging Face versions'});
    const row=(file:string)=>list.locator('.row-item').filter({has:page.getByRole('button',{name:'Inspect '+file,exact:true})});
    const [q4,tiny,q8,f32]=['Acme-7B-Instruct-Q4_K_M.gguf','Acme-7B-Tiny-draft.gguf','Acme-7B-Instruct-Q8_0.gguf','Acme-7B-Instruct-F32.gguf'];
    await expect(list).toContainText('196,077 downloads in 30 days · License: apache-2.0 · Updated Oct 8, 2026');
    await expect(page.getByRole('alert')).toHaveCount(0);
    // Every verdict is an estimate until the header is read; another model's stays one.
    await expect(row(q4)).toContainText('(estimate)');
    await expect(row(q4)).not.toContainText('(estimate)');
    await expect(row(tiny)).toContainText('(estimate)');
    expect(await asked()).toEqual([['hugging_face_models',{query:''}],['hugging_face_repo',{input:'acme/private'}],['hugging_face_repo',{input:link}],['hugging_face_arch',{repo:'acme/Acme-7B-Instruct-GGUF',file:q4,digest:q4}]]);
    expect(await list.getByRole('button',{name:/^Inspect /}).evaluateAll(els=>els.map(el=>el.getAttribute('aria-label')!.slice(8)))).toEqual([q4,tiny,q8,f32]);
    await expect(row(q8)).toContainText('From your link');
    await expect(list.getByText('From your link')).toHaveCount(1);
    await expect(row(q4)).toContainText('Fits at');
    await expect(row(f32)).toContainText("Won't fit at");
    await expect(list).toContainText("2 versions are left out: split into several files, which Ollama can't download.");
    await page.getByLabel('Fit context').selectOption('32768');
    await expect(row(q4)).toContainText('at 32K');
    expect(await list.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath('hugging-face-'+width+'-'+theme+'.png')});

    // The ordinary download: progress in the row and the Activity bar, and Cancel.
    const activity=page.getByRole('status',{name:'Activity'});
    await list.getByRole('button',{name:'Download '+f32,exact:true}).click();
    await expect(activity).toContainText('hf.co/acme/Acme-7B-Instruct-GGUF:F32: downloading');
    await row(f32).getByRole('button',{name:'Cancel download',exact:true}).click();
    await expect(list.getByRole('button',{name:'Download '+f32,exact:true})).toBeVisible();

    await row(q4).click();
    const inspector=page.getByRole('region',{name:'Model inspector'});
    const id='hf.co/acme/Acme-7B-Instruct-GGUF:Q4_K_M';
    await expect(inspector).toContainText('Acme-7B-Instruct-GGUF Q4_K_M');
    await expect(inspector).not.toContainText('KV cache size is estimated');
    await inspector.getByRole('button',{name:/^Download · /}).click();
    await expect(inspector.getByRole('button',{name:'Try model',exact:true})).toBeVisible();
    await toList(page);
    await expect(row(q4)).toContainText('Installed');

    // Installed, it is a model like any other, and its quant comes from the tag.
    await page.getByRole('tab',{name:/^Installed/}).click();
    const installed=page.getByRole('button',{name:'Inspect '+id,exact:true});
    await expect(installed.getByText('Q4_K_M',{exact:true})).toBeVisible();
    await installed.click();
    await inspector.getByText('Use from other apps',{exact:true}).click();
    await expect(inspector.getByRole('button',{name:'Create '+id+'-32k',exact:true})).toBeVisible();
    expect(await inspector.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath('hugging-face-installed-'+width+'-'+theme+'.png')});
    await inspector.getByRole('button',{name:'Try model',exact:true}).click();
    await expect(page.getByRole('combobox',{name:'Chat model'})).toContainText('Acme-7B-Instruct-GGUF');
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('Hugging Face can be browsed and searched, and a model leads back to where you were at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    const asked=()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='hugging_face_models').map((c:any)=>c.args.query));
    const offline=(on:boolean)=>page.evaluate(on=>{(window as any).__e2e.hubOffline=on;},on);
    await offline(true);
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    expect(await asked(),'nothing is asked before the page is opened').toEqual([]);
    await page.getByRole('button',{name:'Hugging Face',exact:true}).click();
    const list=page.getByRole('region',{name:'Hugging Face models'}),versions=page.getByRole('region',{name:'Hugging Face versions'}),box=page.getByLabel('Search Hugging Face or paste a link');
    const row=(id:string)=>list.getByRole('button',{name:'Show versions of '+id,exact:true}),rows=list.getByRole('button',{name:/^Show versions of /});
    await expect(list.getByRole('alert')).toContainText("Anchor couldn't reach Hugging Face.");
    await offline(false);
    await list.getByRole('button',{name:'Try again',exact:true}).click();
    await expect(list.getByRole('heading',{name:'Popular on Hugging Face'})).toBeVisible();

    // What can't fit is hidden and counted, and one press shows it.
    const acme=list.locator('.row-item').filter({has:page.getByRole('button',{name:'Show versions of acme/Acme-7B-Instruct-GGUF',exact:true})});
    await expect(acme).toContainText('7.2B · about 4.0 GiB · 196K downloads in 30 days · updated Dec 9, 2026');
    await expect(acme).toContainText('Fits at 4K');
    await expect(rows).toHaveCount(19);await expect(row('acme/Huge-400B-GGUF')).toHaveCount(0);
    await expect(list).toContainText('1 larger model is hidden.');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath('hugging-face-popular-'+width+'-'+theme+'.png')});
    const fits=page.getByRole('button',{name:'Fits at 4K',exact:true});
    await fits.click();
    await expect(rows).toHaveCount(20);await expect(list.locator('.row-item').first()).toContainText("Won't fit at 4K");
    await fits.click();

    // A model opens its versions in the list's place, and going back returns to its row.
    const last=row('acme/Popular-17-GGUF');
    await last.scrollIntoViewIfNeeded();await last.focus();await page.keyboard.press('Enter');
    const back=page.getByRole('button',{name:'Back to popular models',exact:true});
    await expect(back).toBeFocused();await expect(back).toBeInViewport();
    await expect(versions).toContainText('Q4_K_M');await expect(list).toBeHidden();
    await back.click();
    await expect(last).toBeFocused();await expect(last).toBeInViewport();await expect(versions).toHaveCount(0);

    await box.fill('acme instruct');
    expect(await asked(),'nothing is sent while typing').toEqual(['','']);
    await box.press('Enter');
    await expect(list.getByRole('heading',{name:'Results for “acme instruct”'})).toBeVisible();
    await expect(rows).toHaveCount(2);
    // Without a published size there is no verdict to hide it by.
    await expect(list.locator('.row-item').nth(1)).not.toContainText('Fits');
    await page.screenshot({path:test.info().outputPath('hugging-face-results-'+width+'-'+theme+'.png')});
    await rows.first().click();
    await expect(versions).toContainText('Q4_K_M');
    await page.getByRole('button',{name:'Back to results',exact:true}).click();
    await expect(rows).toHaveCount(2);
    for(const [query,message] of [['nothing','No models match.'],['giants','None of these models fit this Mac.']]){
      await box.fill(query);await box.press('Enter');
      await expect(list).toContainText(message);
    }
    // An empty box goes back to the opening list, without asking again.
    await box.fill('');await box.press('Enter');
    await expect(rows).toHaveCount(19);
    expect(await asked()).toEqual(['','','acme instruct','nothing','giants']);
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('three models can be compared, judged, read again and deleted at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{installed:[{},{},{id:'third:1b',name:'third:1b'}]});
    await nav(page,'Compare').click();
    const ids=[catalog[0].id,catalog[1].id,'third:1b'],run=page.getByRole('button',{name:'Run comparison'});
    // A disabled Run says what is missing.
    await expect(run).toBeDisabled();await expect(run).toHaveAccessibleDescription('Choose two models.');
    await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
    await expect(run).toBeDisabled();await expect(run).toHaveAccessibleDescription('Write a prompt.');
    await page.getByLabel('Prompt',{exact:true}).fill('Explain tides in one paragraph');
    await expect(run).toBeEnabled();
    // One pair of pickers for both ways to compare; only one prompt takes a third model.
    await page.getByRole('button',{name:'Prompt set',exact:true}).click();
    await expect(page.getByRole('combobox',{name:/model$/i})).toHaveCount(2);
    await expect(page.getByRole('combobox',{name:'Model A model'})).toContainText(catalog[0].name);
    await expect(page.getByRole('button',{name:'Add a model'})).toHaveCount(0);
    await page.getByRole('button',{name:'One prompt',exact:true}).click();
    await expect(page.getByLabel('Prompt',{exact:true})).toHaveValue('Explain tides in one paragraph');
    await page.getByRole('button',{name:'Add a model'}).click();
    await expect(run).toBeDisabled();await expect(run).toHaveAccessibleDescription('Choose three models.');
    await selectModel(page,'Model C model','third:1b');
    await expect(page.getByText('All three use the same fixed settings, with randomness off.')).toBeVisible();

    // A stopped run marks the answer it cut short and has nothing to judge.
    const question=page.getByRole('group',{name:'Which answer is better?'}),past=page.getByRole('region',{name:'Past comparisons'});
    await run.click();
    await page.getByRole('main').getByRole('button',{name:'Stop comparison'}).click();
    await expect(page.getByText('This answer was cut off')).toHaveCount(1);
    await expect(run).toBeEnabled();
    await expect(question).toHaveCount(0);await expect(past).toHaveCount(0);

    await run.click();
    await expect(page.getByText('Waiting for its turn…').first()).toBeVisible();
    for(const id of ids) await expect(page.getByText('Answer from '+id,{exact:true})).toBeVisible();
    expect(await page.evaluate(()=>(window as any).__e2e.calls.findLast((c:any)=>c.cmd==='compare_models').args.models)).toEqual(ids);
    await expect(page.getByText('This answer was cut off')).toHaveCount(0);
    await expect(page.getByText('32.0 tok/s',{exact:true})).toHaveCount(3);
    await expect(page.getByText('Fastest')).toHaveCount(0);
    // What was run stays labelled and saved as it was, whatever the pickers and the prompt say now.
    await page.getByRole('button',{name:'Remove model C'}).click();
    await page.getByLabel('Prompt',{exact:true}).fill('Something else');
    await question.getByRole('button',{name:'Answer B',exact:true}).click();
    await expect(question.getByRole('button',{name:'Answer B',exact:true})).toHaveAttribute('aria-pressed','true');
    await expect(past).toContainText('You preferred '+catalog[1].id);
    await question.getByRole('button',{name:'Answer C',exact:true}).click();
    await expect(past).toContainText('You preferred third:1b');
    await expect(past.getByRole('listitem')).toHaveCount(1);
    const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem('e2e.comparisons')!));
    expect(saved).toMatchObject([{models:ids.map(model=>({model,digest:'digest-'+model})),prompts:[{prompt:'Explain tides in one paragraph',choice:'c',answers:ids.map(id=>({text:'Answer from '+id,stats:{eval_count:32,done_reason:'stop'}}))}]}]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:test.info().outputPath('compare-three-'+width+'-'+theme+'.png'),fullPage:true});

    // It is still there after a restart.
    await page.reload();await nav(page,'Compare').click();
    await past.getByRole('button',{name:/Explain tides/}).click();
    for(const id of ids) await expect(past.getByText('Answer from '+id,{exact:true})).toBeVisible();
    await expect(past.getByText('32.0 tok/s',{exact:true})).toHaveCount(3);
    expect(await past.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await past.screenshot({path:test.info().outputPath('past-comparisons-'+width+'-'+theme+'.png')});
    await past.getByRole('button',{name:'Delete',exact:true}).click();
    await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click();
    await expect(past).toHaveCount(0);
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('a prompt set is run, judged without names and only calls a clear preference at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);await nav(page,'Compare').click();
    const [first,second]=[catalog[0].id,catalog[1].id];
    const sets=page.getByRole('region',{name:'Prompt sets'}),past=page.getByRole('region',{name:'Past comparisons'});
    const editor=sets.getByRole('group',{name:'Edit prompt set'}),save=editor.getByRole('button',{name:'Save set'});
    const paste=(n:number,text:string)=>editor.getByLabel('Prompt '+n,{exact:true}).evaluate((el,text)=>{const data=new DataTransfer();data.setData('text',text);el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));},text);

    await page.getByRole('button',{name:'Prompt set',exact:true}).click();
    await sets.getByRole('button',{name:'New set'}).click();
    await editor.getByLabel('Set name').fill('Work');
    await expect(save).toBeDisabled();
    await paste(1,Array.from({length:21},(_,i)=>'Too many '+i).join('\n---\n'));
    await expect(editor.getByRole('alert')).toContainText('up to 20 prompts. This one has 21.');
    await expect(save).toBeDisabled();
    await editor.getByRole('button',{name:'Cancel'}).click();
    await sets.getByRole('button',{name:'New set'}).click();
    await editor.getByLabel('Set name').fill('Work');
    await paste(1,'Task 1\nwith a second line\n---\nTask 2\n---\nTask 3\n---\nTask 4\n---\nTask 5');
    await expect(editor.getByLabel('Prompt 1',{exact:true})).toHaveValue('Task 1\nwith a second line');
    await editor.getByRole('button',{name:'Add a prompt'}).click();
    await expect(editor).toContainText('Use 6 or more prompts for a clear result.');
    await editor.getByLabel('Prompt 6',{exact:true}).fill('Task 6');
    await expect(editor).not.toContainText('Use 6 or more prompts');
    await editor.screenshot({path:test.info().outputPath('prompt-set-editor-'+width+'-'+theme+'.png')});
    await save.click();
    await expect(sets).toContainText('6 prompts');

    // Stop keeps nothing, and a run goes on when you leave the page.
    const run=sets.getByRole('button',{name:'Run set Work'});
    await expect(run).toBeDisabled();await expect(run).toHaveAccessibleDescription('Choose two installed models to run a set.');
    await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
    await run.click();
    await expect(sets.getByRole('status')).toContainText(/Work: Prompt \d of 6, model 1 of 2/);
    await sets.getByRole('button',{name:'Stop',exact:true}).click();
    await expect(run).toBeEnabled();await expect(past).toHaveCount(0);
    await run.click();await nav(page,'Settings').click();
    const activity=page.getByRole('status',{name:'Activity'});
    await expect(activity).toContainText(/Running Work: Prompt \d of 6, model \d of 2/);
    await expect(activity.getByRole('button',{name:'Stop set'})).toBeVisible();
    await expect(activity).toContainText('Work is ready to judge');
    await activity.getByRole('button',{name:'Judge it'}).click();
    await expect(activity).toHaveCount(0);
    await expect(past.getByRole('group',{name:'Prompt 1 of 6'})).toBeFocused();
    await expect(past.getByRole('group',{name:'Prompt 1 of 6'})).toBeInViewport();
    expect(await page.evaluate(()=>(window as any).__e2e.calls.findLast((c:any)=>c.cmd==='run_prompt_set').args.models)).toEqual([first,second]);

    // Picks the answer containing `word` on prompt n, wherever it is shown.
    const judge=async(n:number,word:string|null)=>{
      await expect(past).toContainText('Prompt '+n+' of 6.');
      for(const hint of [first,second,'tok/s']) await expect(past).not.toContainText(hint);
      const place=await past.getByRole('region',{name:'Answer 1'}).getByText('Reply alpha').count()?1:2;
      expect(place).toBe(n%2?1:2);
      await past.getByRole('button',{name:word===null?'About the same':'Answer '+(word==='alpha'?place:3-place)+' is better',exact:true}).click();
    };
    for(const n of [1,2,3]) await judge(n,'alpha');
    await expect(past).toContainText('Prompt 4 of 6.');
    expect(await past.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await past.screenshot({path:test.info().outputPath('prompt-set-judging-'+width+'-'+theme+'.png')});

    // Leaving halfway, even quitting, keeps what was judged.
    await page.reload();await nav(page,'Compare').click();
    await expect(past).toContainText('Names hidden, 3 of 6 judged');
    await past.getByRole('button',{name:/Work/}).click();
    for(const n of [4,5,6]) await judge(n,'alpha');
    // 6 to 0 is the smallest clear result.
    await expect(past).toContainText(first+' won 6, '+second+' won 0, 0 about the same.');
    await expect(past).toContainText('You preferred '+first+'.');
    await expect(past).toContainText('This is your preference on your prompts, not a quality score.');
    await expect(past.getByRole('region',{name:'Answer 1'}).nth(1)).toContainText(second);
    await expect(past.getByText('Your choice',{exact:true})).toHaveCount(6);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(await past.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await past.screenshot({path:test.info().outputPath('prompt-set-result-'+width+'-'+theme+'.png')});

    // 5 to 0 with a tie is not enough, however one-sided it looks.
    await past.getByRole('button',{name:/Work/}).click();
    await page.getByRole('button',{name:'Prompt set',exact:true}).click();
    await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
    await run.click();
    const latest=past.getByRole('listitem').first();
    await expect(latest).toContainText('Prompt 1 of 6.');
    for(const n of [1,2,3,4,5,6]) {
      await expect(latest).toContainText('Prompt '+n+' of 6.');
      await latest.getByRole('button',{name:n===6?'About the same':'Answer '+(n%2?2:1)+' is better',exact:true}).click();
    }
    await expect(latest).toContainText(first+' won 0, '+second+' won 5, 1 about the same.');
    await expect(latest).toContainText('Too few to call.');
    await expect(latest).not.toContainText('You preferred');

    await sets.getByRole('button',{name:'Edit Work'}).click();
    await editor.getByRole('button',{name:'Remove prompt 6'}).click();
    await save.click();
    await expect(sets).toContainText('5 prompts');
    await sets.getByRole('button',{name:'Delete Work'}).click();
    await page.getByRole('alertdialog').getByRole('button',{name:'Delete',exact:true}).click();
    await expect(run).toHaveCount(0);
    await expect(past.getByRole('listitem')).toHaveCount(2);
  });
}

const MARKDOWN='\n\n- one\n- two\n\n```js\nlet tide = 1;\n```';
for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('Compare shows Markdown answers, now and when read again at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{answerExtra:MARKDOWN});await nav(page,'Compare').click();
    await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
    await page.getByLabel('Prompt',{exact:true}).fill('Explain tides');
    await page.getByRole('button',{name:'Run comparison'}).click();
    const main=page.getByRole('main'),items=main.locator('li',{hasText:/^one$/}),code=main.locator('pre',{hasText:/^let tide = 1;$/});
    await expect(items).toHaveCount(2);await expect(code).toHaveCount(2);
    await expect(main).not.toContainText('```');
    await page.screenshot({path:test.info().outputPath('compare-markdown-'+width+'-'+theme+'.png'),fullPage:true});
    await main.getByRole('button',{name:'Answer A',exact:true}).click();
    await main.getByRole('region',{name:'Past comparisons'}).getByRole('button',{name:/Explain tides/}).click();
    await expect(items).toHaveCount(4);await expect(code).toHaveCount(4);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  });

  test('a finished prompt set comes to you and is judged from the keyboard at '+width,async({page})=>{
    await page.setViewportSize({width,height:700});
    await page.addInitScript(theme=>{
      localStorage.setItem('anchor.theme',theme);
      localStorage.setItem('e2e.sets',JSON.stringify([{id:'everyday',name:'Everyday questions',prompts:[1,2,3,4,5,6,7].map(n=>'Question '+n)}]));
    },theme);
    await boot(page,{answerExtra:MARKDOWN});await nav(page,'Compare').click();
    await page.getByRole('button',{name:'Prompt set',exact:true}).click();
    await selectModel(page,'Model A model',catalog[0].name);await selectModel(page,'Model B model',catalog[1].name);
    const sets=page.getByRole('region',{name:'Prompt sets'}),past=page.getByRole('region',{name:'Past comparisons'}),latest=past.getByRole('listitem').first();
    const run=sets.getByRole('button',{name:'Run set Everyday questions'}),activity=page.getByRole('status',{name:'Activity'});
    const prompt=(n:number)=>past.getByRole('group',{name:'Prompt '+n+' of 7'});
    const choices=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('e2e.comparisons')!).at(-1).prompts.map((p:any)=>p.choice));

    // On Compare it opens by itself, in view and with focus.
    await run.click();
    await expect(prompt(1)).toBeFocused();
    const top=(await prompt(1).boundingBox())!.y;expect(top).toBeGreaterThanOrEqual(0);expect(top).toBeLessThan(350);
    await expect(activity).toHaveCount(0);
    await expect(prompt(1).locator('li',{hasText:/^one$/})).toHaveCount(2);
    await expect(prompt(1)).not.toContainText('```');await expect(prompt(1)).not.toContainText('tok/s');
    await page.screenshot({path:test.info().outputPath('prompt-set-arrival-'+width+'-'+theme+'.png')});

    // Holding a key judges one prompt, not the ones after it.
    await page.keyboard.down('1');await expect(prompt(2)).toBeFocused();
    for(let i=0;i<5;i++) await page.keyboard.down('1');
    await page.waitForTimeout(300);await page.keyboard.up('1');
    await expect(prompt(2)).toBeVisible();
    expect(await choices()).toEqual(['a',null,null,null,null,null,null]);
    await page.keyboard.press('0');await expect(prompt(3)).toBeFocused();

    // Back shows the earlier choice and lets you change it, then carries on where you were.
    const back=past.getByRole('button',{name:'Back',exact:true});
    await back.click();await expect(prompt(2)).toBeFocused();
    await expect(prompt(2).getByRole('button',{name:'About the same'})).toHaveAttribute('aria-pressed','true');
    await back.click();await expect(prompt(1)).toBeFocused();await expect(back).toHaveCount(0);
    await expect(prompt(1).getByRole('button',{name:'Answer 1 is better'})).toHaveAttribute('aria-pressed','true');
    await page.keyboard.press('2');await expect(prompt(3)).toBeFocused();
    expect(await choices()).toEqual(['b','same',null,null,null,null,null]);
    for(const id of [catalog[0].id,catalog[1].id]) await expect(past).not.toContainText(id);

    // Typing a number is not judging.
    await sets.getByRole('button',{name:'New set'}).click();
    await sets.getByLabel('Set name').pressSequentially('120');
    await expect(sets.getByLabel('Set name')).toHaveValue('120');
    await sets.getByRole('button',{name:'Cancel'}).click();
    expect((await choices())[2]).toBeNull();

    // Every second prompt shows the second model first, so 1 means a different model.
    await prompt(3).evaluate(el=>el.scrollIntoView());
    for(const n of [3,4,5,6]) {await page.keyboard.press('1');await expect(prompt(n+1)).toBeFocused();}
    await page.keyboard.press('1');
    await expect(past).toContainText(catalog[0].id+' won 3, '+catalog[1].id+' won 3, 1 about the same.');
    await expect(past).toContainText('Too close to call.');
    await expect(past.getByText('Too close to call.')).toBeInViewport();
    // After that nothing can be changed.
    const judged=['b','same','a','b','a','b','a'];
    await page.keyboard.press('2');await page.waitForTimeout(200);
    expect(await choices()).toEqual(judged);
    await expect(past.getByRole('button',{name:/is better|Back|About the same/})).toHaveCount(0);
    await page.screenshot({path:test.info().outputPath('prompt-set-too-close-'+width+'-'+theme+'.png')});

    // Elsewhere the bar keeps it until you open or dismiss it.
    await run.click();await nav(page,'Settings').click();
    await expect(activity).toContainText('Everyday questions is ready to judge');
    await page.screenshot({path:test.info().outputPath('prompt-set-ready-'+width+'-'+theme+'.png')});
    await nav(page,'Compare').click();
    await expect(activity).toContainText('Everyday questions is ready to judge');
    await activity.getByRole('button',{name:'Dismiss'}).click();
    await expect(activity).toHaveCount(0);await expect(latest).toContainText('Names hidden, 0 of 7 judged');

    // It never takes the keyboard from someone who is typing.
    await run.click();await sets.getByRole('button',{name:'New set'}).click();
    await sets.getByLabel('Set name').fill('Next');
    await expect(activity).toContainText('Everyday questions is ready to judge');
    await expect(sets.getByLabel('Set name')).toBeFocused();
    await activity.getByRole('button',{name:'Judge it'}).click();
    await expect(prompt(1)).toBeFocused();await expect(activity).toHaveCount(0);
  });
}

/** Contrast of the focus ring on a control against the page, or 0 without one. */
const ringContrast=(control:Locator)=>control.evaluate(el=>{
  const css=getComputedStyle(el);
  const shadow=[...css.boxShadow.matchAll(/([a-z]+\([^)]*\)) 0px 0px 0px ([\d.]+)px/g)].find(m=>Number(m[2])>0)?.[1];
  const ring=css.outlineStyle!=='none'&&parseFloat(css.outlineWidth)>0?css.outlineColor:shadow;
  if(!ring) return 0;
  const context=Object.assign(document.createElement('canvas'),{width:1,height:1}).getContext('2d')!;
  // Painted over the page, so a see-through ring counts as it looks.
  const luminance=(...colors:string[])=>{
    for(const color of colors){context.fillStyle=color;context.fillRect(0,0,1,1);}
    const [r,g,b]=Array.from(context.getImageData(0,0,1,1).data,v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
    return 0.2126*r+0.7152*g+0.0722*b;
  };
  const page=getComputedStyle(document.body).backgroundColor,[a,b]=[luminance(page),luminance(page,ring)];
  return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
});

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  const start=async(page:Page,options:Parameters<typeof boot>[1]={})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,options);
  };
  const shot=(page:Page,name:string)=>page.screenshot({path:test.info().outputPath(name+'-'+width+'-'+theme+'.png')});
  const set=(page:Page,change:Record<string,unknown>)=>page.evaluate(change=>{Object.assign((window as any).__e2e,change);},change);
  const inspectButton=(scope:Page|Locator,name:string)=>scope.getByRole('button',{name:'Inspect '+name,exact:true});

  test('a failed download says so and offers a way on wherever it shows at '+width,async({page})=>{
    await start(page,{failDownload:true});
    const failed='Download failed: connection lost',model=catalog[2];
    const activity=page.getByRole('status',{name:'Activity'}),inspector=page.getByRole('region',{name:'Model inspector'});
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Download '+model.name,exact:true}).click();
    const row=page.locator('.row-item').filter({has:inspectButton(page,model.name)});
    await expect(row.getByRole('alert')).toContainText(failed);
    await inspectButton(page,model.name).click();
    await expect(inspector.getByRole('alert')).toContainText(failed);
    await expect(inspector).not.toContainText('Downloading…');
    await expect(inspector.getByRole('progressbar')).toHaveCount(0);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await shot(page,'download-failed-inspector');

    // The bottom bar follows you, so it can be dismissed from any page.
    await nav(page,'Settings').click();
    await expect(activity).toContainText(failed);
    await activity.getByRole('button',{name:'Dismiss',exact:true}).click();
    await expect(activity).toHaveCount(0);
    await nav(page,'Explore').click();
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await inspectButton(page,model.name).click();
    await expect(inspector.getByRole('alert')).toHaveCount(0);

    await inspector.getByRole('button',{name:/^Download · /}).click();
    await expect(inspector.getByRole('alert')).toContainText(failed);
    await set(page,{failDownload:false,hold:true});
    await inspector.getByRole('button',{name:'Try again',exact:true}).click();
    await expect(inspector).toContainText('Downloading…');
    await expect(inspector.getByRole('alert')).toHaveCount(0);
    await set(page,{hold:false});
    await expect(inspector.getByRole('button',{name:'Try model',exact:true})).toBeVisible();

    // A version in the library dialog.
    await set(page,{failDownload:true});
    await toList(page);
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    await page.getByRole('button',{name:/^fixture-library/}).click();
    const versions=page.getByRole('dialog',{name:'fixture-library tags'});
    await versions.getByRole('button',{name:'Pull',exact:true}).click();
    await expect(versions.getByRole('alert')).toContainText(failed);
    await expect(versions.getByText('10%',{exact:true})).toHaveCount(0);
    await shot(page,'download-failed-library');
    await versions.getByRole('button',{name:'Dismiss',exact:true}).click();
    await expect(versions.getByRole('alert')).toHaveCount(0);

    // A download can be cancelled from the inspector.
    await set(page,{hold:true});
    await inspectButton(versions,'fixture-library:8b').click();
    await inspector.getByRole('button',{name:/^Download · /}).click();
    await expect(inspector).toContainText('Downloading…');
    await shot(page,'download-running-inspector');
    await set(page,{failDownload:false});
    await inspector.getByRole('button',{name:'Cancel download',exact:true}).click();
    await expect(inspector.getByRole('button',{name:/^Download · /})).toBeVisible();
    await expect(activity).toHaveCount(0);
    await set(page,{hold:false,failDownload:true});

    // Hugging Face used to show its own version of this.
    await toList(page);
    await page.getByRole('button',{name:'Hugging Face',exact:true}).click();
    await page.getByLabel('Search Hugging Face or paste a link').fill('acme/Acme-7B-Instruct-GGUF');
    await page.getByRole('button',{name:'Search',exact:true}).click();
    const file='Acme-7B-Instruct-Q4_K_M.gguf',list=page.getByRole('region',{name:'Hugging Face versions'});
    await list.getByRole('button',{name:'Download '+file,exact:true}).click();
    const alert=list.locator('.row-item').filter({has:inspectButton(page,file)}).getByRole('alert');
    await expect(alert).toContainText(failed);
    await expect(alert.getByRole('button')).toHaveText(['Try again','Dismiss']);
  });

  test('a message that was not sent comes back with the reason at '+width,async({page})=>{
    await start(page);
    await nav(page,'Try').click();
    const main=page.locator('main:visible'),box=page.getByRole('textbox',{name:'Message',exact:true}),send=page.getByRole('button',{name:'Send message'});
    const reason='Another Anchor command is using a model.';
    await set(page,{failChat:reason});
    await box.fill('Why is the sky blue?');await send.click();
    await expect(main.getByRole('alert')).toHaveText(reason);
    await expect(main.getByText('Try your local model',{exact:true})).toBeVisible();
    await expect(box).toHaveValue('Why is the sky blue?');
    const [alertBox,messageBox]=[await main.getByRole('alert').boundingBox(),await box.boundingBox()];
    expect(alertBox!.y+alertBox!.height).toBeLessThanOrEqual(messageBox!.y);
    await shot(page,'chat-failed');

    // It never replaces something typed since.
    await set(page,{hold:true});
    await send.click();
    await expect(main.getByRole('alert')).toHaveCount(0);
    await expect(box).toHaveValue('');
    await box.fill('Something new');
    await set(page,{hold:false});
    await expect(main.getByRole('alert')).toHaveText(reason);
    await expect(box).toHaveValue('Something new');

    // Once it works, the message stays in the chat and the box stays empty.
    await set(page,{failChat:''});
    await send.click();
    await expect(main.getByText('A useful local answer.',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Regenerate'})).toBeVisible();
    await expect(main.getByRole('alert')).toHaveCount(0);
    await expect(box).toHaveValue('');
  });

  test('a message behind another run says what it waits for at '+width,async({page})=>{
    await start(page);
    await set(page,{hold:true});
    await nav(page,'Benchmark').click();
    await page.getByRole('button',{name:'Run suite',exact:true}).click();
    await nav(page,'Try').click();
    const main=page.locator('main:visible'),box=page.getByRole('textbox',{name:'Message',exact:true});
    const waiting=main.getByText('Waiting for the benchmark to finish');
    await box.fill('Are you there?');await page.getByRole('button',{name:'Send message'}).click();
    // Under the message and in the composer.
    await expect(waiting).toHaveCount(2);
    await expect(main.getByText(/generating/)).toHaveCount(0);
    await shot(page,'chat-waiting');
    // Stopped before it was sent, the text comes back, without waiting for the benchmark.
    await page.getByRole('button',{name:'Stop generating',exact:true}).click();
    await expect(box).toHaveValue('Are you there?');
    await expect(waiting).toHaveCount(0);
    await set(page,{hold:false});
    await expect(page.getByRole('status',{name:'Activity'})).toHaveCount(0);
    await page.getByRole('button',{name:'Send message'}).click();
    await expect(main.getByText('A useful local answer.',{exact:true})).toBeVisible();
  });

  test('a download leaves you where you are after opening a model from the palette at '+width,async({page})=>{
    await start(page);
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByLabel('Command palette search').fill(catalog[0].name);await page.keyboard.press('Enter');
    await expect(page.getByRole('region',{name:'Model inspector'})).toBeVisible();
    const find=page.getByRole('tab',{name:'Find',exact:true});
    await toList(page);
    await find.click();
    await page.getByRole('button',{name:'Download '+catalog[2].name,exact:true}).click();
    await expect(page.locator('.row-item').filter({has:inspectButton(page,catalog[2].name)}).getByRole('button',{name:'Try '+catalog[2].name,exact:true})).toBeVisible();
    await expect(find).toHaveAttribute('aria-selected','true');
  });

  test('keyboard focus is easy to see at '+width,async({page})=>{
    await start(page);
    const visible=(control:Locator,what:string)=>expect.poll(()=>ringContrast(control),what).toBeGreaterThanOrEqual(3);
    await page.keyboard.press('Tab');
    await visible(page.locator(':focus'),'the ring every control gets');
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    const search=page.getByLabel('Filter the library');
    await search.focus();
    await visible(search.locator('xpath=..'),'library search');
    await shot(page,'focus-library-search');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button',{name:'tools',exact:true})).toBeFocused();
    await visible(page.locator(':focus'),'a control with its own ring');
    await page.getByRole('button',{name:/^fixture-library/}).click();
    const filter=page.getByLabel('Filter tags');
    await expect(filter).toBeFocused();
    await visible(filter.locator('xpath=..'),'tag filter');
    await shot(page,'focus-tag-filter');
  });

  test('dialogs hold focus and give it back at '+width,async({page})=>{
    await start(page);
    const holds=async(what:string)=>{
      for(let i=0;i<9;i++){
        await page.keyboard.press('Tab');
        // Between the last control and the first, the browser may rest on the page itself.
        expect(await page.evaluate(()=>document.activeElement===document.body||!!document.activeElement?.closest('dialog')),what+', Tab '+(i+1)).toBe(true);
      }
    };
    const openWith=async(control:Locator)=>{await control.focus();await page.keyboard.press('Enter');};
    const search=page.getByRole('button',{name:'Search or run a command'}),query=page.getByRole('textbox',{name:'Command palette search'});

    await openWith(search);
    await expect(query).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(query).toHaveCount(0);
    await expect(search).toBeFocused();

    await inspectButton(page,catalog[0].name).click();
    const remove=page.getByRole('button',{name:'Remove model',exact:true}),confirm=page.getByRole('alertdialog',{name:'Remove model?'});
    await openWith(remove);
    await expect(confirm.getByRole('button',{name:'Cancel',exact:true})).toBeFocused();
    await expect(confirm).toHaveAccessibleDescription(/You can download it again/);
    await holds('remove');
    await shot(page,'dialog-remove');
    // Going to another page with a dialog open would leave the window blocked.
    await page.keyboard.press('Meta+k');
    await expect(query).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(remove).toBeFocused();

    await toList(page);
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    const family=page.getByRole('button',{name:/^fixture-library/}),versions=page.getByRole('dialog',{name:'fixture-library tags'});
    await openWith(family);
    await expect(versions.getByLabel('Filter tags')).toBeFocused();
    await holds('tags');
    await page.keyboard.press('Escape');
    await expect(versions).toHaveCount(0);
    await expect(family).toBeFocused();

    await nav(page,'Benchmark').click();
    await page.getByRole('button',{name:'Run suite',exact:true}).click();
    await expect(page.getByText('32.0',{exact:true}).first()).toBeVisible();
    await page.getByText('Run history',{exact:false}).first().click();
    const share=page.getByRole('button',{name:'Share',exact:true}),card=page.getByRole('dialog',{name:'Share benchmark card'});
    await openWith(share);
    await expect(card.getByRole('button',{name:'Close share preview'})).toBeFocused();
    await holds('share');
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await expect(share).toBeFocused();

    // The memory popover isn't modal, but takes focus and returns it.
    await page.evaluate(id=>{
      (window as any).__e2e.running=[{name:id,digest:null,size:2*1024**3,size_vram:null,context_length:4096}];
      document.dispatchEvent(new Event('visibilitychange'));
    },catalog[0].id);
    const pill=page.getByRole('button',{name:/^1 loaded/});
    await expect(pill).toBeEnabled();
    await openWith(pill);
    await expect(page.getByRole('dialog',{name:'Models in memory'})).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog',{name:'Models in memory'})).toHaveCount(0);
    await expect(pill).toBeFocused();
  });

  test('a list inside an open dialog can be used at '+width,async({page})=>{
    await start(page);
    await nav(page,'Try').click();
    // No dialog has one yet, so put one of the page's lists in a dialog.
    const list=page.getByRole('combobox',{name:'Inference preset'});
    await list.evaluate(el=>{
      const box=el.parentElement!,dialog=document.createElement('dialog');
      box.replaceWith(dialog);dialog.append(box);dialog.showModal();
    });
    await list.click();
    const option=page.getByRole('option',{name:'Default',exact:true});
    await expect(option).toBeVisible();
    await option.click();
    await expect(option).toHaveCount(0);
    await expect(list).toBeFocused();
  });

  test('the command palette keeps its place and opens the page it names at '+width,async({page})=>{
    // The last two models in the catalog: the old list ended long before them.
    const mine=fullCatalog.slice(-2);
    await start(page,{fullCatalog:true,installed:mine.map((m:any)=>({id:m.id,name:m.name}))});
    const palette=page.getByRole('dialog',{name:'Command palette'}),rows=palette.getByRole('listitem');
    const open=()=>page.getByRole('button',{name:'Search or run a command'}).click();
    await open();
    await expect(rows).toHaveCount(9+fullCatalog.length);
    const texts=await rows.allTextContents();
    expect(texts.slice(0,9)).toEqual(['Explore','Find: Suggested','Find: Ollama library','Find: Hugging Face','Benchmark','Try','Compare','Storage','Settings'].map(label=>label+'Page'));
    expect(texts.slice(9,11)).toEqual(mine.map((m:any)=>m.name+'Installed'));
    expect(texts.slice(11).filter(text=>!text.endsWith('Not installed'))).toEqual([]);

    for(let i=0;i<14;i++) await page.keyboard.press('ArrowDown');
    await expect(rows.nth(14)).toBeInViewport({ratio:0.9});
    await shot(page,'palette-arrow14');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('region',{name:'Model inspector'})).toContainText(texts[14].replace('Not installed',''));

    const go=async(label:string)=>{await open();await palette.getByRole('textbox').fill(label);await page.keyboard.press('Enter');await expect(palette).toHaveCount(0);};
    const source=(name:string)=>page.locator('main:visible .button-group').getByRole('button',{name,exact:true});
    await go('Find: Ollama library');
    await expect(source('Ollama library')).toHaveAttribute('aria-pressed','true');
    await go('Find: Suggested');
    await expect(source('Suggested')).toHaveAttribute('aria-pressed','true');
    await go('Find: Hugging Face');
    await expect(source('Hugging Face')).toHaveAttribute('aria-pressed','true');
    // Asking for the same page again works after moving away by hand.
    await source('Suggested').click();
    await go('Find: Hugging Face');
    await expect(source('Hugging Face')).toHaveAttribute('aria-pressed','true');
    await go('Compare');
    await expect(page.getByRole('heading',{name:'Compare',exact:true,level:1})).toBeVisible();
  });

  test('Find rows open from the keyboard and hold no nested buttons at '+width,async({page})=>{
    await start(page);
    const inspector=page.getByRole('region',{name:'Model inspector'}),nested=page.locator('button button, [role=button] button');
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    const name=inspectButton(page,catalog[2].name);
    await expect(name).toBeVisible();
    await expect(nested).toHaveCount(0);
    await name.focus();await page.keyboard.press('Enter');
    await expect(inspector).toBeFocused();
    await expect(inspector).toContainText(catalog[2].id);
    await page.keyboard.press('Escape');
    await expect(name).toBeFocused();
    // The rest of the row still opens it with the mouse.
    await page.locator('.row-item').filter({has:name}).getByText(/GiB est\. RAM/).click();
    await expect(inspector).toContainText(catalog[2].id);
    await page.keyboard.press('Escape');
    await expect(name).toBeFocused();

    await page.getByRole('button',{name:'Hugging Face',exact:true}).click();
    await page.getByLabel('Search Hugging Face or paste a link').fill('acme/Acme-7B-Instruct-GGUF');
    await page.keyboard.press('Enter');
    const file=inspectButton(page,'Acme-7B-Instruct-Q4_K_M.gguf');
    await expect(file).toBeVisible();
    await expect(nested).toHaveCount(0);
    await file.focus();await page.keyboard.press('Enter');
    await expect(inspector).toContainText('hf.co/acme/Acme-7B-Instruct-GGUF:Q4_K_M');
    await shot(page,'find-hugging-face-keyboard');
    await toList(page);

    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    await page.getByRole('button',{name:/^fixture-library/}).click();
    const version=inspectButton(page.getByRole('dialog',{name:'fixture-library tags'}),'fixture-library:8b');
    await version.focus();
    await shot(page,'library-version-focus');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(inspector).toBeFocused();
    await expect(inspector).toContainText('fixture-library:8b');
  });
}

for (const [width,height,theme] of [[1440,900,'light'],[1280,800,'dark']] as const) {
  test('a model opens beside the list without moving the page at '+width,async({page})=>{
    await page.setViewportSize({width,height});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{installed:[{},{},...Array.from({length:24},(_,i)=>({id:'extra-'+i+':1b',name:'extra-'+i+':1b'}))]});
    const list=page.getByLabel('Installed model list'),inspector=page.getByRole('region',{name:'Model inspector'});
    const scroller=page.locator('main:visible > div'),top=()=>scroller.evaluate(el=>el.scrollTop);
    await expect(list.getByRole('button',{name:'Sort by tool calls, most right first'}),'the check columns show in the window Anchor opens in').toBeVisible();
    await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
    await expect(inspector).toBeFocused();
    expect(await top()).toBe(0);
    for(const kept of [page.locator('main:visible h1'),page.getByRole('tab',{name:'Find',exact:true}),page.getByLabel('Fit context')]) await expect(kept).toBeInViewport();
    await page.screenshot({path:test.info().outputPath('inspector-beside-'+width+'-'+theme+'.png')});

    // From far down the list, the inspector is there without going back up for it.
    const last=page.getByRole('button',{name:'Inspect extra-23:1b',exact:true});
    await last.scrollIntoViewIfNeeded();
    const before=await top();expect(before).toBeGreaterThan(200);
    await last.click();
    await expect(inspector).toContainText('extra-23:1b');
    expect(await top()).toBe(before);
    await expect(inspector.getByRole('button',{name:'Try model'})).toBeInViewport();
    await expect(last).toBeInViewport();
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('an embedding model gets no writing speed and no checks at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{fullCatalog:true,installed:[{},{id:'nomic-embed-text',name:'Nomic Embed Text',size_bytes:274e6}]});
    const row=page.getByRole('button',{name:'Inspect Nomic Embed Text',exact:true});
    await expect(row).not.toContainText('tok/s');
    await expect(row.getByTitle("Embedding model, doesn't write text")).toHaveCount(3);
    await page.getByRole('button',{name:'Sort by decode speed, fastest first'}).click();
    await expect(page.getByLabel('Installed model list').getByRole('button',{name:/^Inspect /}).last()).toHaveAccessibleName('Inspect Nomic Embed Text');
    await page.screenshot({path:test.info().outputPath('embedding-row-'+width+'-'+theme+'.png')});
    await row.click();
    const inspector=page.getByRole('region',{name:'Model inspector'});
    await expect(inspector.getByRole('region',{name:'Memory fit'})).toBeVisible();
    await expect(inspector.getByRole('button',{name:'Remove model'})).toBeVisible();
    for(const name of ['Try model','Benchmark']) await expect(inspector.getByRole('button',{name,exact:true})).toHaveCount(0);
    for(const name of ['Tool calls','Long prompts','Early rules']) await expect(inspector.getByRole('region',{name})).toHaveCount(0);
    await expect(inspector).not.toContainText('Decode speed');
    await page.screenshot({path:test.info().outputPath('embedding-inspector-'+width+'-'+theme+'.png')});
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('one of a thing is singular and Settings lists the shortcuts once at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    const card=page.getByRole('button').filter({hasText:'fixture-library'});
    await expect(card).toContainText('1 pull');await expect(card).toContainText('1 tag ');
    await expect(card).not.toContainText(/1 (pulls|tags)/);
    await card.click();
    await expect(page.getByPlaceholder('Filter 1 tag…')).toBeVisible();
    await page.keyboard.press('Escape');
    await nav(page,'Settings').click();
    const shortcuts=page.getByRole('heading',{name:'Shortcuts',exact:true});
    for(const name of ['Appearance','Inference presets','Hardware & server','Privacy & sharing']){
      await page.getByRole('button',{name,exact:true}).click();await expect(shortcuts).toHaveCount(0);
      expect(await page.locator('main:visible').innerText()).not.toMatch(/\S — \S/);
    }
    await page.getByRole('button',{name:'Shortcuts',exact:true}).click();
    await expect(shortcuts).toBeVisible();
    await expect(page.locator('main:visible')).not.toContainText('titlebar');
    await page.screenshot({path:test.info().outputPath('shortcuts-'+width+'-'+theme+'.png')});
  });
}

for (const theme of ['light','dark'] as const) {
  test('status colours are readable as small text on every '+theme+' surface',async({page})=>{
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    const ratios=await page.evaluate(()=>{
      const context=document.createElement('canvas').getContext('2d',{willReadFrequently:true})!;
      const css=getComputedStyle(document.documentElement);
      // Paints the layers in order, so see-through ones are mixed the way the screen mixes them.
      const light=(...layers:string[])=>{
        for(const layer of layers){context.fillStyle=css.getPropertyValue('--'+layer).trim();context.fillRect(0,0,1,1);}
        const [r,g,b]=[...context.getImageData(0,0,1,1).data].map(v=>v/255).map(v=>v<=0.03928?v/12.92:((v+0.055)/1.055)**2.4);
        return 0.2126*r+0.7152*g+0.0722*b;
      };
      const surfaces=[['canvas'],['chrome'],['surface'],['raised'],['canvas','inset'],['canvas','accent-soft']];
      return ['ok','warn','danger'].flatMap(ink=>surfaces.map(on=>{
        const [a,b]=[light(ink),light(...on)].sort((x,y)=>y-x);
        return {pair:ink+' on '+on.join(' + '),ratio:(a+0.05)/(b+0.05)};
      }));
    });
    expect(ratios.filter(r=>r.ratio<4.5)).toEqual([]);
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('every sidebar item opens the page it names, and old Compare links still work at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    for(const name of ['Explore','Benchmark','Try','Compare','Storage','Settings']){
      await nav(page,name).click();
      await expect(page.getByRole('heading',{level:1})).toHaveText(name);
      await expect(page.getByRole('navigation',{name:'Tools'}).locator('[aria-current="page"]')).toHaveAccessibleName(name);
    }
    await nav(page,'Explore').click();
    expect((await page.getByRole('tab').allInnerTexts()).map(text=>text.replace(/\W*\d+$/,''))).toEqual(['Installed','Find']);

    // A comparison keeps its models and prompt while Explore is open.
    await nav(page,'Compare').click();
    await expect(page.getByRole('tab')).toHaveCount(0);
    await page.getByLabel('Prompt',{exact:true}).fill('Still here');
    await page.screenshot({path:test.info().outputPath('compare-page-'+width+'-'+theme+'.png')});
    await nav(page,'Explore').click();

    // The command palette still asks for Compare as a part of Explore.
    await page.getByRole('button',{name:'Search or run a command'}).click();
    await page.getByRole('textbox',{name:'Command palette search'}).fill('Compare');await page.keyboard.press('Enter');
    await expect(page.getByRole('heading',{level:1})).toHaveText('Compare');
    await expect(page.getByLabel('Prompt',{exact:true})).toHaveValue('Still here');
    await nav(page,'Explore').click();
    await expect(page.getByRole('tab',{name:/^Installed/})).toHaveAttribute('aria-selected','true');
  });
}

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('speed has the same two names on every page at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{measurements:true});
    const visible=page.locator('main:visible'),old=/TTFT|throughput|to first token|decode rate|\bt\/s\b/i;
    await expect(page.getByRole('button',{name:'Sort by decode speed, fastest first'})).toHaveText('decode speed');
    expect(await visible.innerText()).not.toMatch(old);
    await nav(page,'Benchmark').click();
    await page.getByRole('button',{name:'Run suite',exact:true}).click();
    await expect(page.getByRole('region',{name:'Benchmark status'})).toContainText('First token 80 ms');
    const table=page.getByRole('table',{name:'Workload results'});
    await expect(table.getByRole('columnheader',{name:'First token',exact:true})).toHaveAttribute('title',/^How long until it starts/);
    await expect(table.getByRole('columnheader',{name:'Decode speed',exact:true})).toHaveAttribute('title',/^How fast it writes/);
    expect(collisions(await drawn(table.getByRole('row').first())),'column headings stay apart').toEqual([]);
    await page.getByText('Run history',{exact:false}).first().click();
    expect(await visible.innerText()).not.toMatch(old);
    await page.screenshot({path:test.info().outputPath('benchmark-names-'+width+'-'+theme+'.png')});
    await nav(page,'Try').click();
    await selectModel(page,'Chat model',catalog[1].name); // the first one is too large to load without a question
    await page.getByLabel('Message',{exact:true}).fill('Hello');await page.keyboard.press('Enter');
    await expect(visible.getByText(/^First token /)).toBeVisible();
    expect(await visible.innerText()).not.toMatch(old);
  });
}

test('a new install follows the system theme and a saved choice stays',async({page})=>{
  const theme=()=>page.evaluate(()=>document.documentElement.dataset.theme);
  await page.emulateMedia({colorScheme:'light'});await boot(page);
  expect(await theme()).toBe('light');
  await page.emulateMedia({colorScheme:'dark'});
  await expect.poll(theme).toBe('dark');
  expect(await page.evaluate(()=>localStorage.getItem('anchor.theme')),'following the system saves nothing').toBeNull();
  await page.evaluate(()=>localStorage.setItem('anchor.theme','dark'));
  await page.emulateMedia({colorScheme:'light'});await page.reload();
  await expect(page.getByRole('heading',{name:'Explore',exact:true})).toBeVisible();
  expect(await theme()).toBe('dark');
});

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('Mac shortcuts open pages, the search and a new chat, but not behind a dialog, at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page);
    const title=page.getByRole('heading',{level:1}),press=(key:string)=>page.keyboard.press(key);
    for(const [i,name] of ['Explore','Benchmark','Try','Compare','Storage','Settings'].entries()){await press('Meta+'+(i+1));await expect(title).toHaveText(name);}
    await press('Meta+1');await press('Meta+f');
    await expect(page.getByRole('textbox',{name:'Search installed models'})).toBeFocused();
    await page.getByRole('tab',{name:'Find',exact:true}).click();await press('Meta+f');
    await expect(page.getByRole('textbox',{name:'Filter suggested models'})).toBeFocused();
    await press('Meta+,');await expect(title).toHaveText('Settings');

    await press('Meta+n');await expect(title).toHaveText('Try');
    const message=page.getByRole('textbox',{name:'Message',exact:true});
    await expect(message).toBeFocused();
    await selectModel(page,'Chat model',catalog[0].name);
    const chats=()=>page.evaluate(()=>(window as any).__e2e.conversations.length);
    await message.fill('First question');await press('Enter');
    await expect(page.getByText('A useful local answer.',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'New chat',exact:true})).toBeEnabled();
    const before=await chats();
    await press('Meta+n');await expect.poll(chats).toBe(before+1);
    await expect(page.getByText('A useful local answer.',{exact:true})).toHaveCount(0);

    // Text editing keeps its own keys: Ctrl+K cuts to the end of the line on a Mac.
    await message.fill('Keep this draft');
    for(const key of ['Control+k','Control+n','Control+f','Meta+Alt+1','Meta+Shift+n']) await press(key);
    await expect(page.getByRole('dialog')).toHaveCount(0);await expect(title).toHaveText('Try');
    expect(await chats()).toBe(before+1);

    // While a dialog or a menu is open, only the palette's own key does anything.
    const blocked=async()=>{for(const key of ['Meta+1','Meta+,','Meta+n','Meta+f']) await press(key);};
    await press('Meta+k');
    const palette=page.getByRole('textbox',{name:'Command palette search'});
    await expect(palette).toBeFocused();await blocked();
    await expect(palette).toBeFocused();await expect(page.locator('main:visible h1')).toHaveText('Try');
    await press('Meta+k');await expect(palette).toHaveCount(0);
    await page.getByRole('combobox',{name:'Inference preset'}).click();await blocked();
    await expect(page.getByRole('listbox')).toBeVisible();await expect(page.locator('main:visible h1')).toHaveText('Try');
    await press('Escape');
    await press('Meta+1');await page.getByRole('tab',{name:'Installed',exact:true}).click();
    await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
    await page.getByRole('button',{name:'Remove model',exact:true}).click();
    await expect(page.getByRole('alertdialog')).toBeVisible();await blocked();await press('Meta+k');
    await expect(page.getByRole('alertdialog')).toBeVisible();await expect(palette).toHaveCount(0);
    await expect(page.locator('main:visible h1')).toHaveText('Explore');
    expect(await chats()).toBe(before+1);
    await page.getByRole('alertdialog').getByRole('button',{name:'Cancel',exact:true}).click();

    await press('Meta+6');await page.getByRole('button',{name:'Shortcuts',exact:true}).click();
    for(const keys of ['⌘K','⌘1 to ⌘6','⌘,','⌘F','⌘N','⌘+ ⌘−','⌘0']) await expect(page.locator('main:visible kbd').filter({hasText:keys}).first()).toBeVisible();
    await page.screenshot({path:test.info().outputPath('shortcut-list-'+width+'-'+theme+'.png')});
  });
}

test('text zoom is on with one permission, and 200% still tells two sizes of a model apart',async({page})=>{
  const read=(file:string)=>JSON.parse(fs.readFileSync(new URL(file,import.meta.url),'utf8'));
  for(const file of ['../src-tauri/tauri.conf.json','./tauri.native.json']) expect(read(file).app.windows[0].zoomHotkeysEnabled,file).toBe(true);
  expect(read('../src-tauri/capabilities/default.json').permissions.filter((p:string)=>p.startsWith('core:webview'))).toEqual(['core:webview:allow-set-webview-zoom']);
  // 200% in the 1280x800 window leaves the page 640x400 to draw in.
  await page.setViewportSize({width:640,height:400});
  await boot(page,{installed:[{},{},{id:catalog[2].id,name:catalog[2].name}]});
  for(const m of catalog){
    const items=await drawn(page.getByRole('button',{name:'Inspect '+m.name,exact:true}));
    expect(collisions(items),m.id).toEqual([]);
    expect(items.find(i=>i.text===m.id),m.id).toMatchObject({clipped:false,lines:1});
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:test.info().outputPath('zoom-200-explore.png')});
});

for (const [width,theme] of [[1000,'light'],[800,'dark']] as const) {
  test('in a narrow window a model takes the place of the list, and going back restores focus and scroll at '+width,async({page})=>{
    await page.setViewportSize({width,height:700});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{installed:[{},{},...Array.from({length:24},(_,i)=>({id:'extra-'+i+':1b',name:'extra-'+i+':1b'}))]});
    const list=page.getByLabel('Installed model list'),inspector=page.getByRole('region',{name:'Model inspector'});
    const top=()=>page.locator('main:visible > div').evaluate(el=>el.scrollTop);
    const row=page.getByRole('button',{name:'Inspect extra-20:1b',exact:true}),back=page.getByRole('button',{name:'Back to Installed',exact:true});
    for(const leave of ['link','x','Escape']){
      await row.scrollIntoViewIfNeeded();
      const before=await top();expect(before).toBeGreaterThan(100);
      await row.click();
      await expect(inspector).toBeFocused();
      await expect(list).toBeHidden();await expect(page.getByRole('tab')).toHaveCount(0);
      expect(await top()).toBe(0);
      for(const shown of [back,page.getByLabel('Fit context'),inspector.getByRole('button',{name:'Try model'})]) await expect(shown).toBeInViewport();
      await expect(back).toHaveText('Installed');
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
      if(leave==='link'){await page.screenshot({path:test.info().outputPath('inspector-alone-'+width+'-'+theme+'.png')});await back.click();}
      else if(leave==='x') await page.getByRole('button',{name:'Close model details'}).click();
      else await page.keyboard.press('Escape');
      await expect(list).toBeVisible();
      await expect(row).toBeFocused();
      expect(Math.abs(await top()-before),leave).toBeLessThanOrEqual(1);
    }

    // Find has its own name, and a card without a button of its own in the inspector gets focus back too.
    await page.getByRole('tab',{name:'Find',exact:true}).click();
    const card=page.getByRole('button',{name:'Inspect '+catalog[2].name,exact:true});
    await card.focus();await page.keyboard.press('Enter');
    await page.getByRole('button',{name:'Back to Find',exact:true}).click();
    await expect(card).toBeFocused();

    // Through the library's dialog, focus returns to the card the dialog was opened from.
    await page.getByRole('button',{name:'Ollama library',exact:true}).click();
    const entry=page.getByRole('button').filter({hasText:'fixture-library'});
    await entry.click();await page.getByText('fixture-library:8b',{exact:true}).click();
    await page.getByRole('button',{name:'Back to Find',exact:true}).click();
    await expect(entry).toBeFocused();

    // A model that is removed leaves no row to return to, so its tab gets the focus.
    await page.getByRole('tab',{name:'Installed',exact:true}).click();
    await row.click();await page.getByRole('button',{name:'Remove model',exact:true}).click();
    await page.getByRole('alertdialog').getByRole('button',{name:'Remove',exact:true}).click();
    await expect(row).toHaveCount(0);await expect(list).toBeVisible();
    await expect(page.getByRole('tab',{name:'Installed',exact:true})).toBeFocused();
  });
}

test('a model opened from the title bar stays closed when the models are read again',async({page})=>{
  await page.setViewportSize({width:800,height:700});
  await boot(page);
  await page.getByRole('button',{name:'Search or run a command'}).click();
  await page.getByRole('textbox',{name:'Command palette search'}).fill(catalog[0].name);await page.keyboard.press('Enter');
  const inspector=page.getByRole('region',{name:'Model inspector'});
  await expect(inspector).toBeVisible();
  await toList(page);
  const reads=()=>page.evaluate(()=>(window as any).__e2e.calls.filter((c:any)=>c.cmd==='list_models').length);
  const before=await reads();
  await page.getByRole('button',{name:'Refresh installed models'}).click();
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(page.getByLabel('Installed model list')).toBeVisible();
  await expect(inspector).toHaveCount(0);
});

for (const [width,theme] of [[1440,'light'],[800,'dark']] as const) {
  test('the inspector leads with the verdict and says what each check found on one line at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    await boot(page,{variants:true,installed:[{arch:llamaArch,size_bytes:4*1024**3},{arch:llamaArch}]});
    await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
    const inspector=page.getByRole('region',{name:'Model inspector'}),checks=inspector.getByRole('region',{name:'Checks on this Mac'});
    const check=(name:string)=>checks.getByRole('region',{name}),shot=(name:string)=>page.screenshot({path:test.info().outputPath(name+'-'+width+'-'+theme+'.png')});
    const summaries=['Other quantizations (3)','Memory and model details','Use from other apps'];
    // Verdict, checks and the closed folds fit in one screen, in the order people decide.
    const order=[inspector.getByRole('button',{name:'Try model'}),inspector.getByRole('region',{name:'Memory fit'}),checks,...summaries.map(text=>inspector.getByText(text,{exact:true}))];
    const tops:number[]=[];
    for(const part of order){await expect(part).toBeInViewport({ratio:1});tops.push((await part.boundingBox())!.y);}
    expect(tops).toEqual([...tops].sort((a,b)=>a-b));
    await expect(inspector.getByRole('region',{name:'Memory fit'})).toContainText(/GiB estimated RAM of 16 GiB/);
    await expect(check('Decode speed')).toContainText('est.');
    for(const name of ['Tool calls','Long prompts','Early rules']) await expect(check(name)).toContainText('Not checked');
    await expect(checks.getByRole('table')).toHaveCount(0);
    await shot('inspector-unchecked');

    // Running, stopped and finished all show in the closed row.
    for(const [name,running,result] of [['Tool calls',/Question \d+ of 50/,'47 of 50'],['Long prompts','Measuring 16K','18.0 s at 16K'],['Early rules',/Question \d+ of 30/,'9 of 10 at 13K']] as const){
      const row=check(name),start=row.getByRole('button',{name:'Check '+name.toLowerCase(),exact:true});
      await expect(start).toHaveText('Check');
      await hold(page,name==='Long prompts'?16384:true);
      await start.click();await expect(row).toContainText(running);
      await row.getByRole('button',{name:'Stop',exact:true}).click();
      await expect(row).toContainText('Not checked');
      await hold(page,false);
      await start.click();await expect(row).toContainText(result,{timeout:15_000}); // GitHub's Macs run the simulated check slowly
      await expect(row.getByRole('button',{name:'Check '+name.toLowerCase()+' again',exact:true})).toHaveText('Again');
      await expect(row.getByRole('table')).toHaveCount(0);
    }
    await expect(check('Early rules'),'measured on Ollama 0.11').toContainText('stale');
    await hold(page,true);
    await check('Decode speed').getByRole('button',{name:'Check decode speed',exact:true}).click();
    await expect(check('Decode speed')).toContainText('Measuring…');
    await hold(page,false);
    await expect(check('Decode speed')).toContainText('32.0 tok/s');
    await expect(check('Decode speed')).not.toContainText('est.');
    for(const name of ['Decode speed','Tool calls','Long prompts','Early rules']){
      const items=await drawn(check(name));
      expect(collisions(items),name).toEqual([]);
      expect(items.filter(i=>i.clipped||i.lines>1),name+' is whole and on one line').toEqual([]);
    }
    expect(await inspector.innerText()).not.toMatch(/score|total/i);
    await shot('inspector-checked');

    // Each row opens by keyboard to what the section used to show.
    const row=check('Tool calls').getByRole('button',{name:/^Tool calls/});
    await row.focus();await page.keyboard.press('Enter');
    await expect(row).toHaveAttribute('aria-expanded','true');
    await expect(check('Tool calls').getByRole('table')).toBeVisible();
    await check('Tool calls').screenshot({path:test.info().outputPath('check-open-'+width+'-'+theme+'.png')});

    // What left the top of the panel is one fold away.
    await inspector.getByText('Memory and model details',{exact:true}).click();
    for(const label of ['Parameters','Quantization','On disk','Publisher','Estimated headroom']) await expect(inspector.locator('dt').filter({hasText:label})).toBeVisible();
    await inspector.getByText('Other quantizations (3)',{exact:true}).click();
    await expect(inspector.getByRole('region',{name:'Quantizations'}).getByRole('button',{name:/^Inspect /}).first()).toBeVisible();
    await shot('inspector-folds');
  });

  test('a cut prompt leads to a copy with the largest context that fits at '+width,async({page})=>{
    await page.setViewportSize({width,height:900});
    await page.addInitScript(theme=>localStorage.setItem('anchor.theme',theme),theme);
    // 10 GiB of weights leaves room on the GPU for 16K and no more.
    await boot(page,{installed:[{size_bytes:10*1024**3,arch:llamaArch}]});
    const id=catalog[0].id,poll=()=>page.evaluate(()=>{document.dispatchEvent(new Event('visibilitychange'));});
    const state=async(context:number|null)=>{await page.evaluate(([id,context])=>{
      const s=(window as any).__e2e;
      s.running=context?[{name:id,digest:null,size:2*1024**3,size_vram:null,context_length:context}]:[];
    },[id,context] as const);await poll();};
    const pill=page.getByRole('button',{name:/^\d loaded/}),popover=page.getByRole('dialog',{name:'Models in memory'}),links=popover.getByRole('button',{name:'Use a larger context'});
    await state(4096);await expect(pill).toContainText('1 loaded');
    await page.evaluate(()=>{(window as any).__e2e.cuts=[{at:new Date().toISOString(),prompt_tokens:9120,kept_tokens:4096}];});await poll();
    await expect(pill).toContainText('prompt cut');
    await pill.click();
    await expect(links).toHaveCount(1);
    await links.click();
    const loaded=page.getByRole('region',{name:'Loaded context'}),create=loaded.getByRole('button',{name:'Create '+id+'-16k',exact:true});
    await expect(loaded).toContainText('Loaded with 4K of context. Longer prompts are cut without an error.');
    await expect(loaded).not.toContainText('at the top');
    await expect(create).toBeInViewport();
    await page.screenshot({path:test.info().outputPath('cut-prompt-offer-'+width+'-'+theme+'.png')});

    // The offer doesn't need the model to stay loaded, and the page's own context doesn't change it.
    await state(null);await expect(pill).toContainText('0 loaded');
    await page.getByLabel('Fit context').selectOption('8192');
    await create.click();
    await expect(loaded.getByRole('status').filter({hasText:'Created.'})).toBeVisible();
    await expect(loaded).toContainText('Then use that name in your other app.');
    expect(await page.evaluate(()=>(window as any).__e2e.calls.find((c:any)=>c.cmd==='create_context_copy').args)).toEqual({from:id,name:id+'-16k',numCtx:16384});
    await loaded.screenshot({path:test.info().outputPath('cut-prompt-copy-'+width+'-'+theme+'.png')});

    // Loaded with the most that fits, there is nothing larger to lead to.
    await state(16384);await pill.click();
    await expect(popover).toContainText('Loaded with 16K of context.');
    await expect(links).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(loaded.getByRole('button',{name:/^Create /})).toHaveCount(0);
  });
}

test('one Escape closes one layer when the Mac web view repeats it',async({page})=>{
  await page.addInitScript(()=>window.addEventListener('keydown',e=>{if(e.isTrusted) (window as any).__pressed=e.timeStamp;},true));
  await boot(page);
  // Chromium sends a key once. The Mac web view sends an unhandled one again, with the same time stamp.
  const escape=async()=>{
    await page.keyboard.press('Escape');
    await page.evaluate(()=>{for(let i=0;i<2;i++){
      const repeat=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true});
      Object.defineProperty(repeat,'timeStamp',{value:(window as any).__pressed});
      (document.activeElement??document.body).dispatchEvent(repeat);
    }});
  };
  const row=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}),inspector=page.getByRole('region',{name:'Model inspector'});
  await row.click();
  const remove=page.getByRole('button',{name:'Remove model',exact:true});
  await remove.click();await expect(page.getByRole('alertdialog')).toBeVisible();
  await escape();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(inspector).toBeVisible();await expect(remove).toBeFocused();

  await page.evaluate(id=>{
    (window as any).__e2e.running=[{name:id,digest:null,size:2*1024**3,size_vram:null,context_length:4096}];
    document.dispatchEvent(new Event('visibilitychange'));
  },catalog[0].id);
  await page.getByRole('button',{name:/^1 loaded/}).click();await expect(page.getByRole('dialog')).toBeVisible();
  await escape();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(inspector).toBeVisible();

  await escape();
  await expect(inspector).toHaveCount(0);await expect(row).toBeFocused();
});

test('a decode speed check waits for a full benchmark instead of sharing its Stop',async({page})=>{
  await boot(page);
  const hold=(on:boolean)=>page.evaluate(on=>{(window as any).__e2e.hold=on;},on);
  await hold(true);
  await nav(page,'Benchmark').click();
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  await nav(page,'Explore').click();
  await page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true}).click();
  const check=page.getByRole('button',{name:'Check decode speed',exact:true});
  await expect(check).toBeDisabled();
  await expect(check).toHaveAttribute('title','Available when the current run finishes');
  await expect(page.getByRole('button',{name:'Check tool calls',exact:true})).toBeEnabled();
  await hold(false);
  await expect(page.getByRole('button',{name:'Check decode speed again',exact:true})).toBeEnabled();
});

test('a benchmark keeps its model when another one is installed meanwhile',async({page})=>{
  await boot(page);
  const refresh=async()=>{await nav(page,'Explore').click();await page.getByRole('button',{name:'Refresh installed models'}).click();};
  const first=page.getByRole('button',{name:'Inspect '+catalog[0].name,exact:true});
  await expect(first).toBeVisible();
  await page.evaluate(()=>{const s=(window as any).__e2e;s.all=s.models;s.models=s.models.slice(1);s.hold=true;});
  await refresh();
  await expect(first).toHaveCount(0);
  await nav(page,'Benchmark').click();
  const picker=page.getByRole('combobox',{name:'Benchmark model'});
  await expect(picker).toContainText(catalog[1].name);
  await page.getByRole('button',{name:'Run suite',exact:true}).click();
  // The new one comes first in the list.
  await page.evaluate(()=>{const s=(window as any).__e2e;s.models=s.all;});
  await refresh();
  await expect(first).toBeVisible();
  await nav(page,'Benchmark').click();
  await expect(picker).toContainText(catalog[1].name);
  await page.evaluate(()=>{(window as any).__e2e.hold=false;});
  await expect(page.getByText(/of 9 workloads completed this run/)).toBeVisible();
});
