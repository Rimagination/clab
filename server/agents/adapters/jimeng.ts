import { randomUUID } from 'node:crypto';
import { jimengOutput, jimengSessionDir } from '../../jimeng-output.js';
import {conversationAssets, rememberAsset, selectAsset, sourceKind, videoStill, wantsContinuation, type Asset} from '../../jimeng-assets.js';
import fs from 'node:fs';
import path from 'node:path';
import { jimengAuto, jimengChoice, jimengKinds, jimengLabels, type JimengKind } from '../../../shared/jimeng.js';
import type { JimengProject, JimengProjects } from '../../../shared/jimeng.js';
import { splitChatAttachmentPaths } from '../../../shared/pasted-image.js';
import type { PermissionDecision } from '../../../shared/permissions.js';
import { dataDirPath } from '../../paths.js';
import { findDef, type AgentDefinition } from '../definitions.js';
import type { AgentEvent, AgentProvider, AgentStatus, SendContext } from '../types.js';
import { findAgentExecutable, resolveAnyLaunchTarget, runCapture } from '../probe.js';
import { JimengMedia, type Execute, type Job, type MediaPlan } from './jimeng-media.js';

type Plan = MediaPlan | {action:'retrieve'};

// A draft can exist before generation is approved. Changing canvases must never
// move the last accepted job (and its result) into another project.
function sessionFiles(contact: string, session: string) {
  const dir = jimengSessionDir(contact, session);
  const state = path.join(dir, 'latest.json');
  const binding = path.join(dir, 'canvas.json');
  const job: Job | undefined = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : undefined;
  const current: JimengProject | undefined = fs.existsSync(binding) ? JSON.parse(fs.readFileSync(binding, 'utf8'))
    : job?.project ? {id:job.project, name:''} : undefined;
  return {dir, state, job, current, bind(project: JimengProject) {
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(binding, JSON.stringify(project), {mode:0o600});
  }};
}
const commands: Record<string,JimengKind> = {
  '图片':'image','生图':'image','image':'image','视频':'video','生成视频':'video','video':'video',
  '配音':'audio','音频':'audio','audio':'audio','3d':'model3d','剧本':'text','大纲':'text','文本':'text',
};

// Type selection is explicit. Only automatic mode infers an operation from the
// user's own message, never from other members, prior turns or host instructions.
function planTurn(ctx: SendContext, source?:Asset): Plan {
  const user = ctx.jimengInput!.trim();
  const clean = (splitChatAttachmentPaths(user)?.text ?? user)
    .replace(/^@(?:即梦短剧|即梦画布|jimeng-(?:canvas|drama))[\s，,：:]*/i,'').trim();
  if (/^(?:\/?取回(?:结果|视频|图片|剧本|音频|3d)|retrieve (?:video|image|result))[\s。.!！]*$/i.test(clean)) return {action:'retrieve'};
  const chosen = jimengChoice(ctx.model);
  if (!chosen && ctx.model && ctx.model !== jimengAuto) throw new Error('当前型号不属于即梦，请刷新模型并重新选择。');
  const command = clean.match(/^\/([^\s]+)\s*/)?.[1]?.toLowerCase();
  const explicit = command && Object.hasOwn(commands,command) ? commands[command] : undefined;
  if (explicit && chosen && explicit !== chosen.kind) throw new Error('当前选的是' + jimengLabels[chosen.kind] + '模型，请切换到' + jimengLabels[explicit] + '模型。');
  const prompt = explicit ? clean.slice(command!.length+1).trim() : clean;
  const action = chosen?.kind ?? explicit ?? (
    /(?:写|策划|讨论|设计|起草).{0,10}(?:大纲|脚本|剧本|分镜|文案|提示词)/.test(prompt) ? 'text'
    : source && /(?:生图|画一|生成.{0,5}(图片|海报|封面)|改图)/.test(prompt) ? 'image'
    : source && (source.kind==='video' || /(?:拍|视频|动画|动起来|一镜|镜头|video|animate)/i.test(prompt)) ? 'video'
    : source?.kind==='image' ? 'image'
    : /^(?:(?:请|帮我|给我)\s*)?(?:生成|制作|做|拍).{0,14}(?:视频|动画)|^generate (?:a )?video/i.test(prompt) ? 'video'
    : /^(?:(?:请|帮我|给我)\s*)?(?:画|生图|生成.{0,8}(?:图|海报|封面))|^generate (?:an? )?image/i.test(prompt) ? 'image'
    : /^(?:生成|制作).{0,8}3d/i.test(prompt) ? 'model3d'
    : /^(?:配音|朗读|生成音频)/.test(prompt) ? 'audio' : 'text');
  const base = {action,model:chosen?.id,prompt};
  const previous = (ctx.jimengTranscript || ctx.history?.slice(-6).map(row=>row.content).join('\n') || '')
    .replace(/\[[^\]\n]*\]\([^)\n]*[\\/]jimeng[\\/][^)\n]*\)/gi,'')
    .replace(/\[附件\]\r?\n(?:- [^\n]+\n?)+/g,'').slice(-3000).trim();
  if (action === 'text') {
    const episode = /(?:第\s*)?(\d{1,3})\s*集/.exec(prompt);
    const script = command === '大纲' || /大纲|梗概|构思|设定|策划|outline/i.test(prompt) ? 'outline' : 'episode';
    return {...base,script,episode:episode ? Number(episode[1]) : 1, reference:previous && previous !== prompt ? previous : undefined};
  }
  if (action === 'audio') {
    const speaker = prompt.match(/^(?:音色|voice)[=:：]\s*([^\n，,]+)[，,\n]/i);
    return {...base,prompt:prompt.slice(speaker?.[0].length ?? 0).trim(),voice:speaker?.[1].trim(),
      seconds:chosen && /music/i.test(chosen.id) ? Number(prompt.match(/(\d+)\s*(?:秒|s\b)/i)?.[1] ?? 30) : undefined};
  }
  const limit = action === 'video' && prompt.match(/^积分上限[：: ]+(\d{1,7})(?:[，,\n ]|$)/);
  if (limit) return {...base, ceiling:Number(limit[1]),prompt:prompt.slice(limit[0].length).trim()};
  const seconds = prompt.match(/(?<![\d.])(\d+)\s*(?:秒|s\b)/i)?.[1];
  if(source && (action==='video'||action==='image')){
    const same=source.kind===action;
    return {...base,source,seconds:action==='video' ? seconds?Number(seconds):same?source.seconds:undefined : undefined,
      ratio:prompt.match(/\d{1,2}:\d{1,2}/)?.[0] ?? source.ratio,
      resolution:prompt.match(/(?:\d{3,4}p|[1248]k)\b/i)?.[0] ?? (same?source.resolution:undefined)};
  }
  const refer = previous && /上[一面个]|根据|接着|刚才|前面|沿用|按.*(?:分镜|剧本|构图)|续写|继续/.test(prompt);
  return {...base, prompt:refer ? previous + '\n\n' + prompt : prompt,
    seconds:action === 'video' && seconds ? Number(seconds) : undefined,
    ratio:action !== 'model3d' ? prompt.match(/\b\d{1,2}:\d{1,2}\b/)?.[0] : undefined,
    resolution:action !== 'model3d' ? prompt.match(/\b(?:\d{3,4}p|[1248]k)\b/i)?.[0] : undefined};
}

export class JimengAdapter implements AgentProvider {
  readonly descriptor;
  private readonly drama: boolean;
  private active = new Map<string, AbortController>();
  private approvals = new Map<string, (allow: boolean) => void>();
  constructor(private def: AgentDefinition, private execute: Execute = runCapture) {
    this.descriptor = def.descriptor;
    this.drama = this.descriptor.id === 'jimeng-drama';
  }

  private binary(kind?: JimengKind) {
    // Canvas text nodes store literal text. Only the drama CLI provides writing models.
    const def = !this.drama && kind === 'text' ? findDef('jimeng-drama') : this.def;
    return def && findAgentExecutable(def,def.descriptor.command!);
  }

  private client() {
    const binary = this.binary();
    if (!binary) throw new Error('请先在通讯录中安装' + this.descriptor.name + '。');
    return new JimengMedia(this.drama, binary, dataDirPath, AbortSignal.timeout(45000), this.execute);
  }

  credits() { return this.client().credits(); }

  async board(session: string, project: string) {
    const {current} = sessionFiles(this.descriptor.id, session);
    if (this.drama || !current || current.id !== project) throw Error('请重新选择当前画布。');
    return this.client().board(current.id);
  }

  // A request naming the canvas can also refer to work made in Jimeng's own editor.
  // Only resolve the bound project. Ignore client-supplied resource IDs and paths.
  async nativeAsset(session:string,input:string,signal:AbortSignal):Promise<Asset|undefined> {
    const author='jimeng-canvas';
    const {current,dir}=sessionFiles(author,session);
    if(this.drama||!current)return;
    const binary=this.binary();
    if(!binary)throw Error('请先安装即梦画布。');
    const cli=new JimengMedia(false,binary,dataDirPath,signal,this.execute);
    const board=await cli.board(current.id);
    const kind=sourceKind(input)??(/视频|成片/.test(input)?'video':/图片|参考图/.test(input)?'image':undefined);
    const nodes=board.nodes.filter(n=>n.resource && (kind?n.type===kind:n.type==='image'||n.type==='video'))
      .sort((a,b)=>a.y-b.y||a.x-b.x);
    const ordinal=input.match(/第\s*(\d+)\s*(?:段|张|个|条|份)/);
    const n=ordinal?nodes[Number(ordinal[1])-1]:nodes.at(-1);
    if(!n?.resource || !['video','audio','image'].includes(n.type))return;
    const type=n.type as Asset['kind'];
    const existing=conversationAssets(session).find(a=>a.author===author && a.kind===type && a.resource===n.resource);
    const file=existing?.file ?? await cli.fetchAsset(current.id,n.resource,type,path.join(dir,'output',randomUUID()));
    if(!file || !jimengOutput(author,session,file) || sessionFiles(author,session).current?.id!==current.id)return;
    const asset:Asset={file,author,kind:type,project:current.id,node:n.id,resource:n.resource,
      ratio:n.ratio,resolution:n.resolution,model:n.model,seconds:n.seconds};
    if(!existing)rememberAsset(file,asset);
    return asset;
  }

  async canvases(session: string, cursor?: string): Promise<JimengProjects> {
    const page = await this.client().projects(cursor);
    const {current} = sessionFiles(this.descriptor.id, session);
    const match = page.items.find(item => item.id === current?.id);
    if (match && !match.url && current?.url) match.url = current.url;
    // Keep the selected item near the top. Do not surface cached links after
    // the user switches accounts or removes a project in Jimeng.
    if (match) page.items.sort((a,b) => Number(b === match) - Number(a === match));
    return {...page, current: current?.id};
  }

  private selecting = new Set<string>();
  async chooseCanvas(session: string, projectId?: string, cursor?: string) {
    if (this.active.has(session) || this.selecting.has(session)) throw new Error('请等当前即梦任务结束后再切换画布。');
    this.selecting.add(session);
    try {
      const files = sessionFiles(this.descriptor.id, session);
      const cli = this.client();
      // Accept an ID from a freshly checked page, never a URL from the client.
      const project = projectId ? (await cli.projects(cursor)).items.find(item => item.id === projectId)
        : await cli.createCanvas();
      if (!project) throw new Error('当前空间中找不到该画布，请刷新列表。');
      files.bind(project);
      if (!project.url) {
        const updated = await cli.projectLink(project.id);
        if (updated?.url) { files.bind(updated); return updated; }
        throw new Error('画布已关联，即梦暂未返回网页链接，请稍后刷新。');
      }
      return project;
    } finally {
      this.selecting.delete(session);
    }
  }

  private cache?: {until:number; list:Promise<{modelId:string;name:string}[]>};

  private async contextPlan(ctx:SendContext,signal:AbortSignal):Promise<Plan>{
    const plan=planTurn(ctx);
    const input=ctx.jimengInput!.replace(/^@(?:即梦短剧|即梦画布|jimeng-(?:canvas|drama))[\s，,：:]*/i,'');
    if(plan.action==='retrieve'||splitChatAttachmentPaths(input)||!wantsContinuation(input)||
       !['image','video','text'].includes(plan.action)||
       (plan.action==='text' && (plan.model || /^\/(?:剧本|大纲|文本)|(?:写|策划|讨论|设计|起草).{0,10}(?:大纲|脚本|剧本|分镜|文案|提示词)/.test(input))))return plan;
    const native=!this.drama && /画布/.test(input);
    if(ctx.allowedTools && !ctx.allowedTools.includes('tools') && !ctx.allowedTools.includes('image'))return plan;
    const source=native ? await this.nativeAsset(ctx.sessionId,input,signal)
      : selectAsset(conversationAssets(ctx.sessionId),input);
    if(!source || source.kind==='audio'){
      if(native || sourceKind(input) || /续拍|续接|续创|下一镜|接着上|继续生成视频/.test(input))
        throw Error('当前会话没有可用的上一镜或参考图。请先选择对应的即梦画布或附上素材，未提交生成。');
      return plan;
    }
    if(!this.drama && source.author==='jimeng-canvas' && !native){
      const {current}=sessionFiles(source.author,ctx.sessionId);
      if(current && (source.resource || source.node)){
        const board=await this.board(ctx.sessionId,current.id);
        const node=board.nodes.find(n=>n.type===source.kind && n.resource &&
          (source.resource ? n.resource===source.resource : n.id===source.node));
        if(node) {
          source.node=node.id;source.project=current.id;
          source.ratio??=node.ratio;source.resolution??=node.resolution;
          source.seconds??=node.seconds;source.model??=node.model;
        } else if(!source.project)throw Error('原素材不在当前画布，请切回原项目或明确附上参考素材。');
        else source.node=undefined;
      }
    }
    return planTurn(ctx,source);
  }
  async listModels(refresh = false, cachedOnly = false) {
    if (cachedOnly) return this.cache?.list ?? [];
    if (!refresh && this.cache && this.cache.until > Date.now()) return this.cache.list;
    const list = this.discover(refresh);
    const entry = this.cache = {until:Date.now()+60000,list};
    const result = await list;
    if (entry === this.cache && !result.length) this.cache = undefined;
    return result;
  }

  private async discover(refresh:boolean) {
    const kinds = jimengKinds.filter(kind=>kind !== 'model3d' || !this.drama);
    const signal = AbortSignal.timeout(18000);
    const lists = await Promise.all(kinds.map(async kind=>{
      const binary = this.binary(kind);
      if (!binary) return [];
      const cli = new JimengMedia(this.drama || kind === 'text',binary,dataDirPath,signal,this.execute);
      const models = await cli.catalog(kind,refresh).catch(()=>[]);
      return models.map(m=>({modelId:'jm.'+kind+'.'+m.id, name:m.name}));
    }));
    const models = lists.flat();
    if (!models.some(m=>this.drama || jimengChoice(m.modelId)?.kind !== 'text')) return [];
    return [{modelId:jimengAuto,name:'自动'}, ...models];
  }

  async probe(): Promise<AgentStatus> {
    this.cache = undefined;
    const binaryPath = this.binary();
    const probedAt = new Date().toISOString();
    if (!binaryPath) return { probedAt, installed: false, availability: 'not-installed', message: this.descriptor.installHint };
    const target = resolveAnyLaunchTarget(binaryPath);
    const result = await this.execute(target, this.drama ? ['status','--json'] : ['auth','status','--format','json','--non-interactive']);
    let data;
    try { data = JSON.parse(result.stdout); } catch { /* Fail closed on unrecognised output. */ }
    const login = this.drama ? data?.logged_in : data?.data?.loggedIn;
    const version = this.drama
      ? (await this.execute(target, ['--version'])).stdout.match(/jimeng-novel ([\d.]+)/)?.[1]
      : data?.data?.version;
    const base = { probedAt, binaryPath, installed: true, version, groupReady: false };
    if (login === false) return { ...base, availability: 'needs-auth', message: '请登录' + this.descriptor.name + '。' };
    if (login !== true || result.code !== 0) return { ...base, availability: 'unknown', message: '无法核实即梦登录状态，请重新检测。' };
    return { ...base, availability:'ready', groupReady:true, message:this.descriptor.name + '已登录。' };
  }

  abort(id: string) { this.active.get(id)?.abort(); }
  dispose() { for (const controller of this.active.values()) controller.abort(); }
  resolvePermission(id: string, decision: PermissionDecision) {
    const resolve = this.approvals.get(id);
    if (!resolve) return false;
    resolve(decision.behavior === 'allow' && decision.optionId === 'once');
    return true;
  }

  private async *approve(signal: AbortSignal, toolName: string, input: Record<string, unknown>): AsyncGenerator<AgentEvent, boolean> {
    signal.throwIfAborted();
    const requestId = randomUUID();
    const expiresAt = Date.now() + 180000;
    let finish!: (allow: boolean) => void;
    const decision = new Promise<boolean>(resolve => { finish = resolve; });
    const deny = () => finish(false);
    const timer = setTimeout(deny, expiresAt - Date.now());
    signal.addEventListener('abort', deny, { once: true });
    this.approvals.set(requestId, finish);
    try {
      // An ordinary full-access grant cannot authorize a purchase.
      yield { type: 'permission_request', requestId, toolName, input, expiresAt, permissionMode: 'default', risk: 'risky',
        options: [{ kind: 'reject_once', id: 'cancel', label: '取消' }, { kind: 'allow_once', id: 'once', label: '确认本次' }] };
      return await decision && !signal.aborted;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', deny);
      this.approvals.delete(requestId);
    }
  }

  async *send(ctx: SendContext): AsyncGenerator<AgentEvent> {
    const binary = this.binary();
    if (!binary) { yield { type: 'error', message: this.descriptor.installHint! }; return; }
    if (this.active.has(ctx.sessionId) || this.selecting.has(ctx.sessionId)) { yield { type: 'error', message: '当前会话已有即梦任务在处理。' }; return; }
    const controller = new AbortController();
    this.active.set(ctx.sessionId, controller);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
    try {
      yield { type: 'init', sessionId: ctx.sessionId, source: 'structured_cli' };
      if (ctx.sessionId.startsWith('canary:')) {
        const models = await this.listModels(true);
        if (!models.length) throw new Error('无法读取即梦模型，请检查登录状态。');
        yield { type:'text', content:'即梦返回了 ' + (models.length - 1) + ' 个模型，未提交生成。' };
      } else if (ctx.jimengInput === undefined || ctx.isolatedReview || ctx.conversationOnly ||
          ctx.permissionMode === 'plan' || ctx.textOnlyRequest) {
        yield { type:'text',content:'即梦通过创作任务生成内容，当前仅可阅读，未提交任务。' };
      } else {
        const view = ctx.jimengInput.trim().replace(/^@(?:即梦画布|jimeng-canvas)\s*/i,'');
        if(!this.drama && /^(?:\/素材|(?:请|帮我)?(?:查看|取回|看一下|打开)(?:即梦)?画布(?:中|上|里|的)*(?:第\s*\d+\s*[张个条段份])?(?:视频|图片|音频|素材|成片))[。！! ]*$/.test(view)){
          if(ctx.allowedTools&&!ctx.allowedTools.includes('tools'))throw Error('当前会话未允许读取即梦画布素材。');
          const asset=await this.nativeAsset(ctx.sessionId,view,signal);
          yield {type:'text',content:asset ? '['+jimengLabels[asset.kind]+']('+asset.file.replaceAll('\\','/').replaceAll(' ','%20')+')' : '当前画布没有找到对应素材。'};
          yield {type:'done'};return;
        }
        const plan = await this.contextPlan(ctx,signal);
        if (ctx.allowedTools && !ctx.allowedTools.includes('tools') &&
          !(plan.action === 'image' && ctx.allowedTools.includes('image'))) {
          yield { type:'text',content:'当前会话未允许调用即梦创作工具。' };
        } else yield* this.createOrFetch(ctx,plan,signal);
      }
      if (!signal.aborted) yield { type: 'done' };
    } catch (error) {
      if (!signal.aborted) yield { type: 'error', message: (error as Error).message };
    } finally {
      this.active.delete(ctx.sessionId);
    }
  }

  private async *createOrFetch(ctx: SendContext, plan: Plan,
    signal: AbortSignal): AsyncGenerator<AgentEvent> {
    const {dir, state, current, bind, job: previous} = sessionFiles(this.descriptor.id, ctx.sessionId);
    let job = previous;
    const kind = plan.action === 'retrieve' ? job?.kind : plan.action;
    const binary = this.binary(kind);
    if (!binary) throw new Error(kind === 'text' ? '文字创作需要安装并登录即梦短剧。' : this.descriptor.installHint);
    const cli = new JimengMedia(this.drama || kind === 'text', binary, dir, signal, this.execute);
    if (plan.action !== 'retrieve') {
      if (plan.episode != null && (plan.episode < 1 || plan.episode > 100)) throw new Error('请指定 1 到 100 之间的集数。');
      if (!plan.prompt.trim() || plan.prompt.length > 8000 || /\0|\{\{(?:node|res|uri|vid):/i.test(plan.prompt) ||
          (plan.ratio != null && (typeof plan.ratio !== 'string' || !/^\d{1,2}:\d{1,2}$/.test(plan.ratio))) ||
          (plan.seconds != null && (!Number.isInteger(plan.seconds) || plan.seconds < 1 || plan.seconds > (plan.action === 'audio' ? 360 : 120))) ||
          (plan.resolution != null && (typeof plan.resolution !== 'string' || !/^(?:\d{3,4}p|[1248]k)$/i.test(plan.resolution))) ||
          (plan.model != null && typeof plan.model !== 'string')) throw new Error('请检查提示词、时长、比例或分辨率，未提交生成。');
      const files = splitChatAttachmentPaths(ctx.jimengInput!)?.paths ?? [];
      const source=plan.source;
      const sourceInfo=source && (source.kind==='video'?'上一段视频的最后一帧':'上一张图片')+' · '+path.basename(source.file);
      if (files.length && (plan.action === 'text' || plan.action === 'audio')) throw new Error('请把剧本或配音要求写在消息正文中。');
      if ((ctx.jimengInput!.includes('\n[附件]\n') && !files.length) ||
          files.some(file => !path.isAbsolute(file) || /^[\\/]{2}/.test(file) ||
            (!/\.(jpe?g|png|webp)$/i.test(file) && !(!this.drama && kind === 'video' && /\.(mp4|mov)$/i.test(file))) ||
            !fs.lstatSync(file).isFile())) throw new Error('请使用本机 JPG、PNG 或 WebP 参考图，画布视频还可引用 MP4 或 MOV 原片。');
      if (!this.drama && kind !== 'text' && !(yield* this.approve(signal, '保存到即梦画布并检查生成条件', {
        提示词: plan.prompt, ...(sourceInfo && {续创参考:sourceInfo,处理:source?.kind==='image'&&source.node&&source.project===current?.id?'引用原生节点':'上传参考图片'}),
        ...(files.length && { 上传参考素材: files }) }))) {
        yield { type: 'text', content: '已取消，未向即梦上传或生成。' }; return;
      }
      if(source){
        if(!jimengOutput(source.author,ctx.sessionId,source.file))throw Error('原素材已不可用，未提交生成。');
        files.push(source.kind==='video'?await videoStill(source.file,signal):source.file);
      }
      fs.mkdirSync(dir, { recursive: true });
      const prepared = await cli.prepare(plan, files, current?.id, bind);
      const title = plan.action === 'text' ? '即梦短剧 · ' + (plan.script === 'outline' ? '写大纲' : '写剧本')
        : this.descriptor.name + ' · 生成' + jimengLabels[plan.action];
      const cost = plan.ceiling != null ? '按实际用量扣费，上限 ' + plan.ceiling + ' 积分'
        : prepared.credits === undefined ? '未提供报价，可能扣除积分'
        : (prepared.reference ? '参考价 ' : '预计 ') + prepared.credits + ' 积分';
      const allowed = yield* this.approve(signal,title + '，' + cost, {
        模型:prepared.name, 提示词:plan.prompt, ...(plan.reference && {参考上文:plan.reference}),
        ...(prepared.voice && {音色:prepared.voice.name}), ...(sourceInfo ? {续创参考:sourceInfo} : files.length && {参考素材:files}),
        ...(plan.episode && {集数:plan.episode}), ...(plan.seconds && {秒数:plan.seconds}),
        ...(plan.ratio && {比例:plan.ratio}), ...(plan.resolution && {分辨率:plan.resolution}),
      });
      if (!allowed) { yield { type: 'text', content: '已取消，未提交生成。' }; return; }
      const id = randomUUID();
      yield { type: 'tool', id, name: plan.action === 'video' ? 'VideoGen' : plan.action === 'image' ? 'ImageGen' : title, input: { model: prepared.model, credits: prepared.credits } };
      job = await prepared.submit();
      job.project ??= current?.id;
      job.model??=prepared.model; job.seconds??=plan.seconds; job.ratio??=plan.ratio; job.resolution??=plan.resolution;
      fs.writeFileSync(state, JSON.stringify(job), {mode:0o600});
      yield { type: 'tool_result', toolId: id, content: '即梦已受理 ' + (job.submitId || job.run) };
    }
    if (!job) { yield { type: 'text', content: '这个会话还没有可取回的即梦任务。' }; return; }
    const task = job.submitId || job.run;
    const label = jimengLabels[job.kind];
    const id = randomUUID();
    if (!job.file || !fs.existsSync(job.file)) {
      yield { type: 'tool', id, name: job.kind === 'video' ? 'VideoGenRetrieve' : '查询' + label + '结果', input: { task } };
      try {
        job.file = await cli.retrieve(job, path.join(dir, 'output', randomUUID()));
        if (job.file) {
          fs.writeFileSync(state, JSON.stringify(job), {mode:0o600});
          if(job.kind!=='text')rememberAsset(job.file,job);
        }
        yield { type: 'tool_result', toolId: id, content: job.file || '等待生成' };
      } catch (error) {
        yield { type: 'tool_result', toolId: id, content: (error as Error).message, isError: true };
        yield { type: 'text', content: '即梦已受理任务 ' + task + '，暂未取回结果。稍后可回复“取回' + label + '”继续查询，无需重新生成。' };
        return;
      }
    }
    if (job.kind === 'text' && job.file) {
      const output = fs.readFileSync(job.file,'utf8').trim();
      if (output && !output.startsWith('{')) { yield {type:'text',content:output}; return; }
    }
    yield { type: 'text', content: job.file ? '[' + label + '](' + job.file.replaceAll('\\','/').replaceAll(' ', '%20') + ')'
      : '即梦任务 ' + task + ' 尚未完成。稍后回复“取回' + label + '”即可继续查询。' };
  }
}
