import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {chatFileTarget} from '../shared/chat-files.js';
import {isJimeng} from '../shared/media.js';
import {splitChatAttachmentPaths} from '../shared/pasted-image.js';
import {getMessagesBySession, getSession} from './db.js';
import {findExecutable} from './agents/probe.js';
import {jimengOutput, jimengSessionDir} from './jimeng-output.js';
import type {JimengAgent} from '../shared/jimeng.js';

export type Asset = {
  file:string; kind:'video'|'image'|'audio'; author:JimengAgent;
  project?:string; node?:string; resource?:string; ratio?:string; resolution?:string; seconds?:number; model?:string;
};

type Details = Partial<Omit<Asset,'author'|'file'|'kind'>>;
function readInfo(file:string) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return undefined; }
}

// Store only the origin of a delivered result. Do not persist tokens or signed URLs.
export function rememberAsset(file:string, info:Details) {
  const {project,node,resource,ratio,resolution,seconds,model}=info;
  try {
    fs.writeFileSync(path.join(path.dirname(file),'origin.json'),JSON.stringify({
      project,node,resource,ratio,resolution,seconds,model
    }),{flag:'wx',mode:0o600});
  } catch { /* Old results can also be resolved through latest.json or the native project. */ }
}

export function conversationAssets(session:string) {
  const chat=getSession(session);
  const assets:Asset[]=[];
  if(!chat)return assets;
  const seen=new Set<string>();
  for(const row of getMessagesBySession(session).reverse()){
    const author=row.author_agent_id ?? (chat.kind==='direct'?chat.agent_id:null);
    if(row.role!=='assistant'||!author||!isJimeng(author)||!/[\\/]jimeng[\\/]/.test(row.content))continue;
    for(const match of row.content.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)){
      const target=chatFileTarget(match[1]);
      if(!target || target.kind==='document' || seen.has(target.file))continue;
      const hit=jimengOutput(author,session,target.file);
      if(!hit || !hit.size)continue;
      const file=hit.abs;
      const dir=jimengSessionDir(author,session);
      const latest=readInfo(path.join(dir,'latest.json'));
      const info=readInfo(path.join(path.dirname(file),'origin.json')) ?? (latest?.file===file ? latest : {});
      const bound=readInfo(path.join(dir,'canvas.json'))?.id;
      if(bound && info.project && info.project!==bound)continue;
      const resource=/^dreamina-([\w-]+)\./.exec(path.basename(file))?.[1];
      assets.push({author,file,kind:target.kind,resource:resource??info.resource,project:info.project,
        node:info.node,ratio:info.ratio,resolution:info.resolution,seconds:info.seconds,model:info.model});
      seen.add(target.file);
      if(assets.length>=32)return assets;
    }
  }
  return assets;
}

export function sourceKind(text:string) {
  if(/(?:上一?张|这张|图片节点|参考图|原图|上图|刚才的图|第\s*\d+\s*张|图生视频|previous image)/i.test(text))return 'image';
  if(/(?:音频|配音素材|录音)/.test(text))return 'audio';
  if(/(?:尾帧|最后一帧|上一?段|原片|这段|视频节点|上一?个视频|第\s*\d+\s*段|previous (?:clip|video))/i.test(text))return 'video';
}

export function wantsContinuation(text:string) {
  if(/(?:不要|不用|无需|别)(?:沿用|接着|继续|参考|续[拍写创接])|从头开始|全新(?:的)?(?:视频|图片)/.test(text))return false;
  return /^(?:请)?继续(?:[，,。\s！!]|$)|(?:接着|续拍|续接|续创|续上|往下拍|延长(?:视频|镜头)|下一个?镜头|下一镜|尾帧|最后一帧|上一?段|接上|让它|让他接着|继续(?:生成|做|拍|让|上|刚才|这)|(?:用|接|让|按|参考|基于|把|沿用|照着|根据).{0,12}(?:上张|上一张|上图|这张|原图|这段|原片|上一[个条]|刚才|上一个|画布|前面|上面.{0,3}(?:图|视频))|continue (?:from |the |this )?(?:last |previous )?(?:clip|video|shot)|last frame)/i.test(text);
}

export function selectAsset(assets:Asset[], text:string, kind=sourceKind(text)) {
  const candidates=assets.filter(a=>kind ? a.kind===kind : a.kind!=='audio');
  const nth=text.match(/第\s*(\d+)\s*(?:段|张|个|条|份)/);
  return nth ? candidates[candidates.length-Number(nth[1])] : candidates[0];
}

// Decode the final displayed frame, including for variable-frame-rate clips.
// An image2 sequence with update=1 overwrites the temporary PNG until EOF.
export async function videoStill(file:string, signal:AbortSignal, preview=false) {
  const exe=findExecutable('ffmpeg');
  if(!exe)throw Error('需要 FFmpeg 才能提取上一段的画面。请直接附上首帧图片。');
  const dir=path.dirname(file);
  const dest=path.join(dir,preview?'clab-preview.jpg':'clab-last-frame.png');
  const stat=fs.lstatSync(dest,{throwIfNoEntry:false});
  if(stat?.isFile() && stat.nlink===1 && stat.size && stat.mtimeMs>=fs.statSync(file).mtimeMs)return dest;
  const temp=path.join(dir,randomUUID()+path.extname(dest));
  try {
    const args=['-nostdin','-hide_banner','-v','error','-protocol_whitelist','file,pipe',
      ...(!preview?['-sseof','-1']:[]),'-f',/\.webm$/i.test(file)?'matroska':'mov',
      '-i',file,'-map','0:v:0','-an','-sn','-dn',
      ...(preview ? ['-vf','thumbnail=30,scale=480:-2,tile=3x1','-frames:v','1','-q:v','3']
        : ['-fps_mode','passthrough']),'-update','1','-f','image2',temp];
    await promisify(execFile)(exe,args,{windowsHide:true,signal,timeout:30000,maxBuffer:512*1024});
    if(!fs.statSync(temp).size)throw Error();
    fs.renameSync(temp,dest);
    return dest;
  } catch {
    signal.throwIfAborted();
    throw Error('未能从原片取帧，请附上参考图片。没有提交生成。');
  } finally { fs.rmSync(temp,{force:true}); }
}

export function requestsAssets(input:string) {
  const text=splitChatAttachmentPaths(input)?.text??input;
  return /即梦|画布|上[一个张段条]+.{0,5}(视频|图片|素材|镜头)|视频|成片|首帧|尾帧|抽帧|素材|这[张段条]|刚才.{0,4}(图|片)|剪辑|分镜|配音|jimeng|previous clip/i.test(text);
}

// Only local tool-capable members in this conversation receive paths. Never accept
// a path from the trigger as evidence that Jimeng actually delivered the file.
export async function assetContext(assets:Asset[], input:string, signal:AbortSignal) {
  if(!assets.length)return '';
  const primary=selectAsset(assets,input);
  const chosen=[...new Set([...(primary?[primary]:[]),...assets.slice(0,4)])];
  const lines=chosen.map((asset,i)=> (i+1)+'. '+asset.kind+' '+JSON.stringify(asset.file));
  if(primary?.kind==='video'){
    try { lines.push('原片抽帧预览（仅用于看图） '+JSON.stringify(await videoStill(primary.file,signal,true))); }
    catch {signal.throwIfAborted();}
  }
  return ['【本会话即梦素材，按本次请求选用】','可用文件工具查看、引用或处理下列原件。输出另存，保留原件。只有实际读取后才描述画面，不能读取时说明限制。不要代为提交付费任务。',
    ...lines,'【即梦素材结束】'].join('\n');
}
