import './lib/temp-data-dir.ts';
import {closeTestDatabases} from './lib/close-test-databases.mjs';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {registry} from '../server/agents/registry.ts';
import {registerChatRoutes} from '../server/routes/chat.ts';
import {registerCustomAgentRoutes} from '../server/routes/custom-agents.ts';
import {CHAT_ATTACHMENT_SEPARATOR} from '../shared/pasted-image.ts';
import {conversationAssets} from '../server/jimeng-assets.ts';
import {jimengSessionDir} from '../server/jimeng-output.ts';
import {createMessage} from '../server/db.ts';
const dir = process.env.CLAB_DATA_DIR;
const canvas = 'jimeng-canvas', drama = 'jimeng-drama';
const calls = [], approvals = [];
const projects = new Map();
const expiry = '2026-12-30T15:59:59Z';
let pending = false, unknown = false;
const ok = data => ({code:0,stdout:JSON.stringify({ok:true, data}),stderr:''});
const execute = async (_binary,args) => {
  const arg = key => args[args.indexOf(key) + 1];
  const cmd = args.slice(0,2).join(' ');
  calls.push(args);
  assert.notEqual(args[0],'exec','native operation must not invoke a planner');
  if (cmd === 'model ls' || cmd === 'model list') {
    const type = arg('--type');
    const ids = {image:['seedream-test','other-image'],video:['seedance-test','seed-v2'],text:['script_bird','test-writer'],
      audio:['seedtts_3.0'],model3d:['shape-test']}[type];
    const items = ids.map(model=>({model,type,displayName:model}));
    if (type==='video') items.push({model:'recast-test',type,modes:[{name:'recreate'}]});
    if (type==='audio') items.push({model:'seed_audio_v1',type,modes:[{name:'tts',scenario:'text-reading'}]});
    if (type==='model3d') items.push({model:'image-only',type,modes:[{name:'image_to_3d',flags:[{flag:'--prompt',maxLength:0}]}]});
    return ok(cmd === 'model ls' ? {items}
      : {models:ids.map(modelId=>({modelId,name:modelId,kind:type}))});
  }
  if (cmd === 'script episode' || cmd === 'script outline') return ok({thread_id:'thread-script',run_id:'run-script'});
  if (cmd === 'script result') {
    fs.writeFileSync(arg('--out'),'蓝色雨伞下的主角');
    return ok({status:'completed'});
  }
  if (cmd === 'voice list') return ok({speakers:[{id:'voice-id', name:'测试音色'}]});
  if (cmd === 'voice ls') return ok({models:{[arg('--model')]:{items:[{voiceName:'无可用编号'},{voiceName:'测试音色',voiceId:'101'}]}}});
  if (cmd === 'node recreate' && args[3]==='inspect') return ok({items:[{preflight:{status:'ready'}}]});
  if (cmd === 'node recreate') return ok({items:[{submitId:arg('--submit-id')}]});
  if (cmd === 'auth account') return ok({userId:'private-id',credits:{available:'40',details:[
    {available:'10',expiresAt:expiry},{available:'12',expiresAt:'invalid'},{available:'18',expiresAt:expiry},
  ]}});
  if (cmd === 'canvas ls') return ok({items:[...projects.values(),{projectId:'unsafe',webUrl:'https://jimeng.jianying.com.evil.test/'}]});
  if (cmd === 'canvas list') return ok({items:[{project_id:'proj',name:'Drama',url:'https://jimeng.jianying.com/drama/fixture'}]});
  if (cmd === 'canvas create') {
    if (args.includes('--name')) return ok({projectId:'proj',name:'Drama',url:'https://jimeng.jianying.com/drama/fixture'});
    const projectId = arg('--project-id');
    const project = {projectId,name:'Canvas',webUrl:'https://jimeng.jianying.com/canvas/'+projectId};
    projects.set(projectId,project);
    return ok({project});
  }
  if (cmd === 'resource upload') return ok({resourceId:'ref1',...(args.includes('--as-node') && {nodeId:'node_frame'})});
  if (cmd === 'node ls') return ok({projectId:arg('--project-id'),items:[{nodeId:'node1'}]});
  if (cmd === 'node show') {
    const projectId=arg('--project-id');
    const video=projectId==='crab-project';
    return ok({projectId,nodes:[{node:{projectId,nodeId:'node1',type:video?'video':'image',
      currentResourceId:video?'crab-result':'image-1',layout:{x:0,y:0,width:250,height:200},
      generation:{model:video?'seedance-test':'seedream-test',ratio:'16:9',resolution:'720p',durationSeconds:5}}}]});
  }
  if (cmd === 'node create') {
    assert.equal(args.includes('--run'),false);
    return ok({node:{nodeId:'node1'}});
  }
  if (cmd === 'node quote') return ok({items:[{status:'ready'}],totalMaxCredits:25,confirmable:true,confirmationRequired:true});
  if (cmd === 'node confirm') {
    assert.equal(arg('--credit-ceiling'),'25');
    return ok({creditConfirmationToken:'test/token+only='});
  }
  if (cmd === 'node run') {
    assert.equal(arg('--credit-token'),'test/token+only=');
    return ok({items:[{submitId:arg('--submit-id')}]});
  }
  if (cmd === 'operation wait') return ok({state:'succeeded',resources:[{resourceId:'image-1'}]});
  if (cmd === 'resource download') {
    const kind = calls.findLast(a=>a[0]==='node' && a[1]==='create')[2];
    fs.writeFileSync(path.join(arg('--output'),kind==='model3d'?'sample.glb':kind==='audio'?'sample.mp3':'sample.png'),'fixture');
    return ok({downloaded:true});
  }
  if (cmd === 'credit estimate') return ok({...(unknown?{total:0,unknownCount:1}:{estimatedCredits:19,priceStatus:'available'}),
    items:[{estimatedCredits:unknown?null:19,priceStatus:unknown?'unknown':'available'}]});
  if (args[0] === 'generate-audio') return ok({projectId:'proj',thread_id:'thread-1',run_id:'audio-1'});
  if (args[0] === 'generate-video') return ok({projectId:'proj',thread_id:'thread-1',run_id:'run-1'});
  if (args[0] === 'query-result') {
    if (arg('--run-id')==='audio-1') {
      fs.writeFileSync(path.join(arg('--out'),'voice.mp3'),'fixture');
      return ok({status:'completed'});
    }
    assert.equal(arg('--run-id'),'run-1');
    if (pending) return ok({status:'running'});
    fs.writeFileSync(path.join(arg('--out'),'shot.mp4'),'fixture');
    return ok({status:'completed'});
  }
  throw Error('Unexpected CLI call '+cmd);
};
for (const id of [canvas,drama]) {
  const provider = registry.getProvider(id);
  assert.equal(provider.constructor.name,'JimengAdapter');
  provider.binary = () => process.execPath;
  provider.execute = execute;
}
const get = registry.get.bind(registry);
registry.get = id => {
  const info = get(id);
  return info && {...info,status:{...info.status,availability:'ready',installed:true,groupReady:true}};
};
registry.needsProbe = () => false;
registry.ensureProbed = async () => {};
const app = express();
app.use(express.json());
const host = {serverPort:null,port:0};
registerChatRoutes(app,host);
registerCustomAgentRoutes(app,{
  resetConfiguredCache:()=>{}, reloadCustomDefs:()=>{},
  workbuddyModels:async()=>[{modelId:'sdk-default',name:'SDK Default'}],
});
const server = app.listen(0,'127.0.0.1');
await once(server,'listening');
host.port = server.address().port;
const origin = 'http://127.0.0.1:'+host.port;
const post = (api, body) => fetch(origin+'/api/'+api,{method:'POST',headers:{origin,'content-type':'application/json'},
  body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
async function chat(fields, decisions = []) {
  const res = await post(fields.agentIds?'group-chat':'chat',{sessionId:randomUUID(),clientMessageId:randomUUID(),
    controlId:randomUUID(),orchestration:'dispatch',worktree:false,permissionMode:'bypassPermissions', ...fields});
  if (res.status !== 200) assert.fail(await res.text());
  let text = '';
  const seen = new Set();
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    for (const line of text.split('\n').slice(0,-1)) {
      if (!line.includes('permission_request') || !line.includes('requestId')) continue;
      const event = JSON.parse(line.replace(/^data:\s*/,''));
      if (!event.requestId || seen.has(event.requestId)) continue;
      seen.add(event.requestId);
      approvals.push(event.toolName);
      const allow = decisions.shift();
      assert.notEqual(allow,undefined,'unexpected authorization');
      const reply = await post('permission-response',{requestId:event.requestId,behavior:allow?'allow':'deny',optionId:allow?'once':'cancel'});
      assert.equal(reply.status,200);
    }
  }
  assert.doesNotMatch(text,/test\/token/);
  assert.equal(decisions.length,0,text.slice(-700));
  return text;
}
try {
  const group = {sessionId:randomUUID(),agentIds:[canvas,drama]};
  const menu = async id => (await fetch(origin+'/api/agents/'+id+'/models?refresh=1')).json();
  const catalog = await menu(drama);
  assert.equal(catalog.selectable,true);
  assert.equal(catalog.defaultModel,'jm.auto');
  const options = catalog.models;
  assert.deepEqual(options.map(m=>m.modelId),['jm.auto','jm.text.script_bird','jm.text.test-writer','jm.image.seedream-test',
    'jm.image.other-image','jm.video.seedance-test','jm.video.seed-v2','jm.audio.seedtts_3.0']);
  assert.ok((await menu(canvas)).models.some(m=>m.modelId==='jm.model3d.shape-test'));
  assert.equal((await menu('workbuddy')).models[0].modelId,'sdk-default');
  console.log('PASS public picker catalogs for both Jimeng contacts and WorkBuddy');
  const last = (...keys) => calls.findLast(a=>keys.every((k,i)=>a[i]===k));
  const flag = (args,key) => args[args.indexOf(key)+1];
  assert.match(await chat({...group,replyTarget:{agentId:drama,modelId:'jm.text.test-writer'},message:'为短剧写个大纲'},[true]),/蓝色雨伞/);
  assert.equal(flag(last('script','outline'),'--model-key'),'test-writer');
  assert.match(await chat({...group,replyTarget:{agentId:canvas,modelId:'jm.text.script_bird'},message:'接着上一位写剧本'},[true]),/蓝色雨伞/);
  assert.match(flag(last('script','episode'),'--characters'),/蓝色雨伞/);
  console.log('PASS native script models, both members in the same group, prior member context');
  const ref = path.join(dir,'ref.png');
  fs.writeFileSync(ref,'fixture');
  const image = {agentId:canvas,message:'/生图 月光'+CHAT_ATTACHMENT_SEPARATOR+'- '+ref};
  const start = calls.length;
  assert.match(await chat(image,[false]),/已取消/);
  assert.equal(calls.length,start);
  const draft = randomUUID();
  assert.match(await chat({...image,sessionId:draft},[true,false]),/已取消/);
  assert.equal(calls.some(a=>a[1]==='run'),false);
  assert.match(await chat(image,[true,true]),/sample\.png/);
  assert.ok(calls.some(a=>a.includes('res:ref1')));
  assert.match(approvals.at(-1),/25/);
  console.log('PASS no upload before consent, no charge on denial, single-use approval in full access, result');
  const read = async api => (await fetch(origin+'/api/'+api)).json();
  assert.deepEqual(await read('jimeng/credits'),{available:40,details:[{available:28,expiresAt:Date.parse(expiry)}]});
  const canvases = (id,agent=canvas) => 'jimeng/'+agent+'/canvases?sessionId='+id;
  const saved = await read(canvases(draft));
  assert.equal(saved.current,[...projects.keys()][0]);
  assert.equal(saved.items.find(p=>p.id==='unsafe').url,undefined);
  assert.equal((await read(canvases(group.sessionId))).current, undefined);
  assert.equal((await post(canvases(draft),{})).status,400);
  assert.equal((await post(canvases(draft),{action:'select',projectId:'stale'})).status,502);
  const chosen = await (await post(canvases(group.sessionId),{action:'select',projectId:saved.current,url:'https://evil.test'})).json();
  assert.equal(chosen.url,projects.get(saved.current).webUrl);
  const other = await (await post(canvases(group.sessionId,drama),{action:'create'})).json();
  assert.equal(other.id,'proj');
  assert.equal((await read(canvases(group.sessionId,drama))).current,'proj');
  assert.equal((await read(canvases(group.sessionId))).current,chosen.id);
  assert.match(await chat({...group,replyTarget:{agentId:canvas,modelId:'jm.image.other-image'},message:'给我画一棵树'},[true,false]),/已取消/);
  assert.equal(flag(last('node','create'),'--project-id'),chosen.id);
  const created = await (await post(canvases(draft),{action:'create'})).json();
  assert.notEqual(created.id,saved.current);
  assert.equal((await read(canvases(draft))).current,created.id);
  console.log('PASS filtered credits, expiry, safe project URLs, drafts, explicit creation, per-chat and per-agent canvas binding');
  const original={sessionId:randomUUID(),agentId:canvas};
  await chat({...original,message:'/生图 小螃蟹'},[true,true]);
  assert.equal(conversationAssets(original.sessionId).length,1);
  assert.equal(conversationAssets(randomUUID()).length,0);
  const uploadCount=()=>calls.filter(a=>a[0]==='resource'&&a[1]==='upload').length;
  const before=uploadCount();
  await chat({...original,message:'让上一张图片动起来，拍一个视频'},[true,false]);
  assert.equal(uploadCount(),before);
  assert.equal(flag(last('node','create','video'),'--ref'),'node:node1');
  assert.equal(flag(last('node','create','video'),'--mode'),'first_last_frame');
  assert.doesNotMatch(flag(last('node','create','video'),'--prompt'),/sample\.png|output|附件/);
  assert.match(await chat({...original,sessionId:randomUUID(),message:'接着上一段拍下去'}),/当前会话没有/);
  console.log('PASS previous image -> native reference, no duplicate upload, missing source stops');
  if(process.env.ORIG_CRAB){
    for(const multi of [false,true]){
      const sessionId=randomUUID();
      const request=multi?{sessionId,agentIds:[canvas,'codex'],replyTarget:{agentId:canvas,modelId:'jm.auto'}}:{sessionId,agentId:canvas};
      await chat({...request,message:'/视频 起始镜头'},[false]);
      const sub=jimengSessionDir(canvas,sessionId);
      const video=path.join(sub,'output',randomUUID(),'dreamina-crab-result.mp4');
      fs.mkdirSync(path.dirname(video),{recursive:true});
      fs.copyFileSync(process.env.ORIG_CRAB,video);
      fs.writeFileSync(path.join(sub,'canvas.json'),JSON.stringify({id:'crab-project'}));
      createMessage({id:randomUUID(),session_id:sessionId,role:'assistant',author_agent_id:canvas,
        content:'[视频]('+video.replaceAll('\\','/')+')',created_at:new Date().toISOString()});
      await chat({...request,message:'接着上一段，让小螃蟹钻进沙洞'},[true,false]);
      const upload=last('resource','upload');
      assert.ok(upload.includes('--as-node'));
      assert.equal(fs.readFileSync(flag(upload,'--file')).subarray(1,4).toString(),'PNG');
      const videoArgs=last('node','create','video');
      assert.equal(flag(videoArgs,'--ref'),'node:node_frame');
      assert.equal(flag(videoArgs,'--mode'),'first_last_frame');
      assert.equal(flag(videoArgs,'--project-id'),'crab-project');
      assert.equal(flag(videoArgs,'--duration'),'5');
      assert.equal(flag(videoArgs,'--ratio'),'16:9');
      assert.equal(flag(videoArgs,'--resolution'),'720p');
      console.log('PASS actual crab last frame and simulated quote in '+(multi?'group':'direct'));
      if(multi){
        let received='';
        const originalStream=registry.stream;
        registry.stream=function(id,ctx){
          if(id!=='codex')return originalStream.call(this,id,ctx);
          received=ctx.prompt;
          return (async function*(){
            yield {type:'init',sessionId:ctx.sessionId};
            yield {type:'text',content:'已读取测试素材。'};
            yield {type:'done'};
          })();
        };
        try {
          await chat({...request,replyTarget:{agentId:'codex'},message:'查看即梦画布里的视频，分析最后一帧'});
          assert.ok(received.includes(JSON.stringify(video)),received.slice(0,300));
          const preview=path.join(path.dirname(video),'clab-preview.jpg');
          assert.ok(received.includes(JSON.stringify(preview))&&fs.statSync(preview).size>512);
          const lastReceived=received;
          await chat({...request,replyTarget:{agentId:'codex'},message:'帮我回答一道数学题'});
          assert.notEqual(received,lastReceived);
          assert.ok(!received.includes('【本会话即梦素材'));
          console.log('PASS group member received usable original and decoded preview only on relevant turns');
        } finally {registry.stream=originalStream;}
      }
    }
  }
  const movie = {sessionId:randomUUID(),agentId:drama,message:'/视频 雨中 5 秒 9:16'};
  unknown = true;
  assert.match(await chat(movie),/积分报价/);
  assert.equal(calls.some(a=>a[0]==='generate-video'),false);
  unknown = false;
  pending = true;
  assert.match(await chat({...movie,sessionId:randomUUID()},[false]),/已取消/);
  assert.match(await chat(movie,[true]),/尚未完成/);
  pending = false;
  assert.match(await chat({...movie,message:'/取回视频'}),/shot\.mp4/);
  assert.match(await chat({...movie,message:'取回视频'}),/shot\.mp4/);
  assert.equal(calls.filter(a=>a[0]==='generate-video').length,1);
  assert.equal(calls.filter(a=>a[0]==='query-result').length,2);
  assert.match(await chat({agentId:drama,message:'取回视频'}),/没有可取回/);
  console.log('PASS incomplete quotes, delayed video, repeat retrieval without resubmission, session isolation');
  assert.match(await chat({...group,replyTarget:{agentId:drama,modelId:'jm.video.seed-v2'},message:'用上面的构图生成视频'},[true]),/shot\.mp4/);
  assert.equal(flag(last('generate-video'),'--model'),'seed-v2');
  assert.match(flag(last('generate-video'),'--prompt'),/蓝色雨伞/);
  const total = calls.length;
  assert.match(await chat({agentId:drama,message:'设计视频',permissionMode:'plan'}),/未提交任务/);
  assert.equal(calls.length,total);
  assert.match(await chat({agentId:canvas,model:'jm.image.other-image',message:'一片森林'},[true,true]),/sample\.png/);
  assert.equal(flag(last('node','create','image'),'--model'),'other-image');
  assert.match(await chat({agentId:canvas,model:'jm.model3d.shape-test',message:'一辆车'},[true,true]),/sample\.glb/);
  assert.equal(flag(last('node','create','model3d'),'--mode'),'text_to_3d');
  assert.match(await chat({agentId:drama,model:'jm.audio.seedtts_3.0',message:'欢迎'},[true]),/voice\.mp3/);
  assert.equal(flag(last('generate-audio'),'--speaker'),'voice-id');
  assert.match(await chat({agentId:canvas,model:'jm.audio.seedtts_3.0',message:'欢迎'},[true,true]),/sample\.mp3/);
  assert.equal(flag(last('node','create','audio'),'--voice-id'),'101');
  await chat({agentId:canvas,model:'jm.audio.seed_audio_v1',message:'欢迎'},[true,true]);
  assert.equal(flag(last('node','create','audio'),'--scenario'),'text-reading');
  await chat({agentId:canvas,model:'jm.model3d.image-only',message:'生成模型'+CHAT_ATTACHMENT_SEPARATOR+'- '+ref},[true,true]);
  assert.equal(last('node','create','model3d').includes('--prompt'),false);
  const clip = path.join(dir,'clip.mp4');
  fs.writeFileSync(clip,'fixture');
  const recast = {agentId:canvas,model:'jm.video.recast-test',message:'动作迁移'+CHAT_ATTACHMENT_SEPARATOR+'- '+ref+'\n- '+clip};
  assert.match(await chat(recast,[true]),/积分上限/);
  assert.equal(last('node','recreate'),undefined);
  await chat({...recast,message:'积分上限:12\n'+recast.message},[true,true]);
  assert.equal(flag(last('node','recreate'),'--credit-ceiling'),'12');
  assert.equal(flag(last('node','recreate'),'--sub-mode'),'motion_transfer');
  console.log('PASS canvas voice scenario, image-only 3D and explicit recreation budget');
  assert.match(await chat({agentId:drama,model:'jm.video.offline',message:'下雨'}),/重新选择/);
  assert.match(await chat({agentId:drama,model:'jm.text.script_bird',message:'/视频 下雨'}),/请切换/);
  console.log('PASS exact selection for image, video, audio, 3D and group, no fallback, plan restrictions');
} finally {
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await closeTestDatabases(dir);
}
