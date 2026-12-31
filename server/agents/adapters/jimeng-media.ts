import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveAnyLaunchTarget, runCapture } from '../probe.js';

import {jimengLabels, jimengWebUrl, type JimengCredits, type JimengKind, type JimengProject, type JimengProjects} from '../../../shared/jimeng.js';
import type { JimengBoard, JimengNode } from '../../../shared/jimeng.js';
import type { Asset } from '../../jimeng-assets.js';

export type MediaPlan = {
  action: JimengKind;
  script?: 'episode' | 'outline';
  episode?: number;
  reference?: string;
  voice?: string;
  ceiling?: number;
  prompt: string;
  model?: string;
  seconds?: number;
  ratio?: string;
  resolution?: string;
  source?: Asset;
};

export type Job = {
  kind: MediaPlan['action'];
  project?: string;
  submitId?: string;
  thread?: string;
  run?: string;
  file?: string;
  node?:string;
  resource?:string;
  model?:string;
  ratio?:string;
  seconds?:number;
  resolution?:string;
};

export type Execute = typeof runCapture;
type Row = Record<string, unknown>;

function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function projectInfo(value: unknown): JimengProject | undefined {
  const row = object(value);
  const id = row.projectId ?? row.project_id ?? row.id;
  if (typeof id !== 'string' || !/^[\w][\w:.-]{0,199}$/.test(id)) return;
  const title = row.name ?? row.title ?? row.projectName ?? row.project_name;
  return { id, name: typeof title === 'string' ? title.slice(0, 180) : '',
    url: jimengWebUrl(row.webUrl ?? row.web_url ?? row.url ?? row.projectUrl ?? row.project_url) };
}

function amount(value: unknown) {
  if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function rows(value: unknown, depth = 0): Row[] {
  if (depth > 6 || !value || typeof value !== 'object') return [];
  return [object(value), ...Object.values(value).flatMap(item => rows(item, depth + 1))];
}

function field(value: unknown, ...keys: string[]): string | undefined {
  for (const key of keys) for (const row of rows(value)) {
    const id = row[key];
    if (typeof id === 'string' && /^[\w][\w:.-]{0,199}$/.test(id)) return id;
  }
}

function price(quote: unknown, drama: boolean) {
  const data = object(quote);
  const item = Array.isArray(data.items) && data.items.length === 1 ? object(data.items[0]) : {};
  // "credit estimate --model" returns estimatedCredits, batch estimates return total.
  const value = drama ? data.estimatedCredits ?? data.total : data.totalMaxCredits;
  const status = data.priceStatus ?? item.priceStatus;
  const reference = status === 'reference';
  if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(Math.ceil(value)) ||
      (drama ? ((data.unknownCount ?? 0) !== 0 || (reference ? value === 0 : status !== 'available') ||
        (data.items != null && (item.estimatedCredits !== value || item.priceStatus !== status)))
        : (!Number.isInteger(value) || item.error || (data.confirmable !== true && !(value === 0 && data.confirmationRequired === false))))) {
    throw new Error('即梦没有返回可核实的积分报价，未提交生成。');
  }
  if (data.affordable === false || item.affordable === false) throw new Error('本次预计需要 ' + value + ' 积分，当前余额不足，未提交生成。');
  return {credits:value, reference};
}

function checked(value: string | undefined, label: string) {
  if (!value) throw new Error('即梦未返回' + label + '。请先查看即梦中的任务，避免重复提交。');
  return value;
}

function modelEntries(data: unknown, kind: JimengKind) {
  const list = object(data).models ?? object(data).items ?? data;
  return (Array.isArray(list) ? list.map(object) : []).flatMap(row => {
    const id = row.modelId ?? row.model ?? row.modelKey;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][\w.:/-]{0,140}$/.test(id) ||
        (row.kind && row.kind !== kind) || row.available === false || row.enabled === false || row.disabled === true) return [];
    return [{id, name:String(row.displayName || row.name || id), preferred:row.isDefault === true,
      modes: Array.isArray(row.modes) ? row.modes.map(m => typeof m === 'string' ? {name:m} as Row : object(m)) : []}];
  });
}

// Only fixed, typed commands reach the official executables. No shell or third-party planner.
export class JimengMedia {
  constructor(readonly drama: boolean, private binary: string, private cwd: string,
    private signal: AbortSignal, private execute: Execute = runCapture) {}

  private async call(args: string[], timeoutMs = 30000, full = true) {
    this.signal.throwIfAborted();
    const flags = this.drama ? (full ? ['--json','--full'] : ['--json']) : ['--format', 'json', '--non-interactive'];
    const result = await this.execute(resolveAnyLaunchTarget(this.binary), [...args, ...flags],
      { cwd: this.cwd, timeoutMs, signal: this.signal });
    this.signal.throwIfAborted();
    let raw: Row = {};
    try { raw = object(JSON.parse(result.stdout)); } catch { /* Never export raw terminal output or bearer links. */ }
    if (result.timedOut || result.code !== 0 || raw.ok === false || raw.status === 'error' ||
        raw.status === 'failed' || !Object.keys(raw).length) {
      const code = String(object(raw.error).code || raw.code || '');
      if (/AUTH|LOGIN/.test(code)) throw new Error('请在通讯录中登录' + (this.drama ? '即梦短剧' : '即梦画布') + '，然后刷新模型。');
      const hint = /^[A-Za-z0-9_]{1,60}$/.test(code) ? '（' + code + '）' : '';
      throw new Error((result.timedOut ? '即梦响应超时' : '即梦未完成操作') + hint + '。请查看原任务状态，避免重复提交。');
    }
    return raw.data ?? raw;
  }

  async catalog(kind: JimengKind, refresh = false) {
    const data = await this.call(['model',this.drama ? 'list' : 'ls','--type',kind,
      ...(!this.drama && refresh ? ['--refresh'] : [])], 16000);
    return modelEntries(data,kind);
  }

  async credits(): Promise<JimengCredits> {
    const account = object(await this.call(this.drama ? ['credit','get','--scope','me'] : ['auth','account'], 12000));
    const credits = object(account.credits);
    const available = amount(this.drama ? account.balance : credits.available ?? account.availableCredits);
    if (available === undefined) throw new Error('即梦没有返回个人积分余额。');
    const buckets = new Map<number, number>();
    for (const entry of Array.isArray(credits.details) ? credits.details : []) {
      const row = object(entry);
      const count = amount(row.available);
      const expiresAt = typeof row.expiresAt === 'string' ? Date.parse(row.expiresAt) : NaN;
      if (count && Number.isFinite(expiresAt)) buckets.set(expiresAt, (buckets.get(expiresAt) ?? 0) + count);
    }
    return { available, details: [...buckets].sort(([a],[b]) => a-b).map(([expiresAt, available]) => ({available, expiresAt})) };
  }

  async projects(cursor?: string): Promise<JimengProjects> {
    const data = object(await this.call(['canvas', this.drama ? 'list' : 'ls', '--limit', '50',
      ...(cursor ? ['--cursor', cursor] : [])], 15000));
    if (!Array.isArray(data.items)) throw new Error('即梦没有返回画布列表。');
    const next = data.nextCursor ?? data.next_cursor;
    return { items: data.items.map(projectInfo).filter((p): p is JimengProject => !!p),
      nextCursor: typeof next === 'string' && next && data.hasMore !== false ? next : undefined };
  }

  async createCanvas(): Promise<JimengProject> {
    const name = 'Clab ' + new Date().toISOString().slice(0, 16).replace('T', ' ');
    const id = randomUUID();
    const data = object(await this.call(this.drama ? ['canvas','create','--name',name]
      : ['canvas','create',name,'--project-id',id]));
    const project = projectInfo(data.project ?? data);
    if (!project || (!this.drama && project.id !== id)) throw new Error('请刷新画布列表确认创建结果，避免重复新建。');
    return project;
  }

  async projectLink(id: string) {
    if (!this.drama) return (await this.projects()).items.find(p => p.id === id);
    // Some drama list versions only return a summary. "get" includes the main
    // canvas URL. Omit --full so the raw node document stays in Jimeng.
    const info = projectInfo(await this.call(['canvas','get','--project-id',id], 15000, false));
    if (info?.id === id) return info;
  }

  async board(project: string): Promise<JimengBoard> {
    const scope = ['--project-id', project];
    const list = object(await this.call(['node','ls',...scope,'--limit','50']));
    if (list.projectId !== project || !Array.isArray(list.items)) throw Error('无法读取画布。');
    const ids = list.items.map(item => object(item).nodeId).filter((id): id is string =>
      typeof id === 'string' && /^[\w-]{1,128}$/.test(id)).slice(0,50);
    const nodes: JimengNode[] = [];
    // Keep account metadata, resource URLs, prompts from other projects and
    // authorization data out of the renderer. Use actual cloud coordinates.
    for (let i=0; i<ids.length; i+=10) {
      const shown = object(await this.call(['node','show',...scope,...ids.slice(i,i+10).flatMap(id=>['--node-id',id])]));
      if (shown.projectId !== project || !Array.isArray(shown.nodes)) throw Error('无法读取画布节点。');
      for (const record of shown.nodes) {
        const node = object(object(record).node);
        const {x,y,width,height} = object(node.layout);
        if (node.projectId !== project || typeof node.nodeId !== 'string' || !ids.includes(node.nodeId) ||
            typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number' ||
            ![x,y,width,height].every(Number.isFinite) || width<=0 || height<=0) continue;
        const {prompt,model,ratio,resolution,durationSeconds} = object(node.generation);
        nodes.push({id:node.nodeId, x,y,width,height,
          model:typeof model==='string' && /^[\w./:-]{1,140}$/.test(model)?model:undefined,
          ratio:typeof ratio==='string' && /^\d{1,2}:\d{1,2}$/.test(ratio)?ratio:undefined,
          resolution:typeof resolution==='string' && /^(?:\d{3,4}p|[1248]k)$/i.test(resolution)?resolution:undefined,
          seconds:typeof durationSeconds==='number' && Number.isInteger(durationSeconds)?durationSeconds:undefined,
          upstream: Array.isArray(node.upstreamNodeIds) ? node.upstreamNodeIds.filter(id => ids.includes(id)) : [],
          type: typeof node.type === 'string' ? node.type : '',
          title: typeof node.title === 'string' ? node.title.slice(0,180) : '',
          prompt: typeof prompt === 'string' ? prompt.slice(0,4000) : '',
          resource: typeof node.currentResourceId === 'string' && /^[\w-]{1,128}$/.test(node.currentResourceId)
            ? node.currentResourceId : undefined });
      }
    }
    return {nodes,hasMore:list.hasMore===true || nodes.length!==list.items.length};
  }

  private async speaker(model: string, requested?: string) {
    if (!this.drama && model === 'legacy_tts') {
      if (!requested || !/^[1-9]\d{0,18}$/.test(requested)) {
        throw new Error('旧版 Seed TTS 不提供音色列表，请在首行写“音色:数字编号”，或选择 Seed TTS 3.0。');
      }
      return {id:requested,name:requested};
    }
    const data = await this.call(['voice',this.drama ? 'list' : 'ls','--model',model]);
    const voices = this.drama ? object(data).speakers : object(object(object(data).models)[model]).items;
    const options = (Array.isArray(voices) ? voices : []).map(object)
      .filter(v => this.drama ? typeof v.id === 'string' : typeof v.voiceId === 'string' && /^[1-9]\d*$/.test(v.voiceId));
    const chosen = requested ? options.find(v => [v.id,v.voiceId,v.voiceName,v.name].includes(requested)) : options[0];
    if (!chosen) throw new Error('没有找到可用音色，请检查音色名称或模型。');
    return {id:checked(field(chosen,'id','voiceId'),'音色编号'), name:String(chosen.voiceName ?? chosen.name)};
  }

  async prepare(plan: MediaPlan, files: string[], project?: string, onCreated?: (project: JimengProject) => void) {
    const { action, prompt, seconds, ratio, resolution } = plan;
    const entries = await this.catalog(action);
    const fromFrame = action==='video' && !!plan.source && !this.drama;
    const candidates = fromFrame ? entries.filter(m=>!m.modes.length || m.modes.some(mode=>mode.name==='first_last_frame')) : entries;
    const selected = plan.model ? entries.find(m => m.id === plan.model)
      : candidates.find(m=>m.id===plan.source?.model) ?? candidates.find(m => m.preferred) ?? candidates[0];
    if (!selected) throw new Error('即梦当前账号未提供所选' + jimengLabels[action] + '模型，请刷新清单重新选择。');
    const {id:model, name, modes} = selected;
    const supports = (mode:string) => modes.some(m => m.name === mode);
    const recreate = !this.drama && action === 'video' && supports('recreate') && !fromFrame;
    if (plan.ceiling != null && !recreate) throw new Error('积分上限仅用于画布原片复刻。普通生成将先显示报价。');
    if (action === 'text') {
      if (!this.drama) throw new Error('请登录即梦短剧再创作剧本。');
      // Standalone writing mode. No project, canvas or script node is created.
      return {model, name, credits:undefined, reference:false, voice:undefined, submit:async ():Promise<Job> => {
        const script = plan.script ?? 'outline';
        const args = script === 'episode'
          ? ['--current-episode', String(plan.episode ?? 1), '--current-episode-summary', prompt,
            '--characters', plan.reference || '按创作要求设定角色', '--story-engine',prompt, '--requirement',prompt]
          : ['--episode-num', String(plan.episode ?? 1), '--idea',prompt, ...(plan.reference ? ['--ref-content',plan.reference] : [])];
        const data = await this.call(['script',script,'--model-key',model,...args,'--request-id',randomUUID()],90000);
        return {kind:action, thread:checked(field(data,'thread_id','threadId'),'剧本线程编号'),
          run:checked(field(data,'run_id','runId'),'剧本任务编号')};
      }};
    }
    const music = !this.drama && action === 'audio' && supports('music');
    const scenario = !this.drama && action === 'audio' && modes.some(m => m.scenario === 'text-reading')
      ? (/^配音[：:]/.test(prompt) && !plan.voice ? 'omni-dubbing' : 'text-reading') : undefined;
    const useVoice = action === 'audio' && !music && scenario !== 'omni-dubbing' && (!this.drama || /^(seedtts_3\.0|elevenlabs-v4)$/i.test(model) ||
      (plan.voice && model === 'seedaudio_1.5'));
    if (plan.voice && !useVoice) throw new Error('当前模型不支持指定音色，请切换到配音模型。');
    const voice = useVoice ? await this.speaker(model,plan.voice) : undefined;
    const opts = ['--model',model, ...(seconds && (action === 'video' || music) ? ['--duration', String(seconds)] : []),
      ...(resolution ? ['--resolution',resolution] : [])];
    const layout = ratio ? ['--ratio',ratio] : [];
    if (this.drama) {
      const quote = await this.call(['credit','estimate',...opts, ...(ratio ? ['--param','ratio='+ratio] : [])]);
      // A voice model can report that no pre-computed per-prompt price exists.
      const pricing = action === 'audio' && object(quote).priceStatus === 'unknown' &&
        object(quote).estimatedCredits == null && object(quote).total == null && !object(quote).unknownCount
        ? {credits:undefined,reference:false} : price(quote,true);
      return { model,name,voice,...pricing, submit: async (): Promise<Job> => {
        const data = await this.call(['generate-' + action, ...opts, ...layout, '--prompt', prompt,
          ...(voice ? ['--speaker',voice.id] : []),
          ...(project ? ['--project-id', project] : []), ...files.flatMap(f => ['--image', f])], 120000);
        const created = projectInfo(object(data).project ?? data);
        if (!project && created && created.id === field(data, 'projectId','project_id')) onCreated?.(created);
        return { kind: action, project: field(data, 'projectId', 'project_id') ?? project,
          thread: checked(field(data, 'thread_id','threadId'), '短剧线程编号'),
          run: checked(field(data, 'run_id','runId'), '短剧任务编号') };
      } };
    }
    const videos = files.filter(f => /\.(mp4|mov)$/i.test(f));
    const images = files.length - videos.length;
    const subMode = /动作迁移|模仿动作/.test(prompt) ? 'motion_transfer' : /创意改写/.test(prompt) ? 'creative_recast' : 'object_swap';
    if (recreate && (videos.length !== 1 || images < 1 || plan.ceiling == null)) {
      throw new Error('原片复刻需要一个视频和至少一张参考图。即梦不提供预报价，请在首行写“积分上限:数字”，下一行写复刻要求。');
    }
    const mode = action === 'audio' ? (music ? 'music' : 'tts')
      : action === 'model3d' ? (images ? 'image_to_3d' : 'text_to_3d')
      : action === 'image' ? (images ? 'i2i' : 't2i')
      : recreate ? 'recreate' : videos.length || images > 2 ? 'm2v' : images ? 'first_last_frame' : 't2v';
    const spec = modes.find(m => m.name === mode && (!scenario || m.scenario === scenario));
    if (modes.length && !spec) throw new Error(name + ' 不支持这种输入，请更换模型或调整参考素材。');
    const refsSpec = object(spec?.references);
    const types = Array.isArray(refsSpec.types) ? refsSpec.types.map(object) : [];
    for (const [type,n] of [['image',images],['video',videos.length]] as const) {
      const entry = types.find(t=>t.mediaType===type);
      if (types.length && (n < Number(entry?.min ?? 0) || n > Number(entry?.max ?? 0))) {
        throw new Error(name + ' 不支持当前参考素材的类型或数量，请调整后再试。');
      }
    }
    const flags = Array.isArray(spec?.flags) ? spec.flags.map(object) : [];
    const subModes = flags.find(f=>f.flag==='--sub-mode')?.values;
    if (recreate && Array.isArray(subModes) && !subModes.includes(subMode)) throw new Error('该型号不支持所选复刻方式。');
    const omitPrompt = flags.some(f => f.flag === '--prompt' && f.maxLength === 0);
    if (!project) {
      const created = await this.createCanvas();
      onCreated?.(created);
      project = created.id;
    }
    const canvas = project;
    const scope = ['--project-id', canvas];
    const refs: string[] = [];
    let sourceVideo: string | undefined;
    for (const file of files) {
      const origin = plan.source;
      if(origin?.kind==='image' && origin.node && origin.project===canvas && file===origin.file){
        refs.push('node:'+origin.node);
        continue;
      }
      const video = videos.includes(file);
      const resource = await this.call(['resource','upload',...scope,'--file',file,...(video ? ['--type','video'] : []),
        ...(origin ? ['--as-node','--name',origin.kind==='video'?'上一镜尾帧.png':path.basename(file)] : [])], 120000);
      const id = checked(field(resource, 'resourceId'), '参考素材编号');
      const sourceNode=origin && field(resource,'nodeId');
      if (recreate && video) sourceVideo = id;
      else refs.push(sourceNode ? 'node:'+sourceNode : 'res:' + id);
    }
    if (recreate) {
      const source = await this.call(['node','create','video',...scope,'--resource-id',checked(sourceVideo,'原片编号'),
        '--import-kind','local_upload','--submit-id',randomUUID()]);
      const target = [...scope,'--node-id',checked(field(source,'nodeId'),'原片节点'),'--model',model];
      const check = object(await this.call(['node','recreate','video','inspect',...target]));
      if (!Array.isArray(check.items) || object(object(check.items[0]).preflight).status !== 'ready') {
        throw new Error('即梦尚未确认原片可用于复刻，未提交生成。');
      }
      return {model,name,voice,credits:undefined,reference:false,submit:async ():Promise<Job>=>{
        const submitId = randomUUID();
        const data = await this.call(['node','recreate','video',...target,'--sub-mode',subMode,
          ...refs.flatMap(ref=>['--ref',ref]),'--prompt',prompt,'--submit-id',submitId,
          '--credit-ceiling',String(plan.ceiling)],90000);
        if (field(data,'submitId') !== submitId || rows(data).some(row=>row.error)) {
          throw new Error('原片复刻未确认提交，请用任务编号 ' + submitId + ' 核对，避免重复生成。');
        }
        return {kind:action,project:canvas,submitId};
      }};
    }
    const saved = await this.call(['node','create', action, ...scope, '--title', 'Clab ' + jimengLabels[action], ...(voice ? ['--voice-id',voice.id] : []),
      '--mode', mode, ...(scenario ? ['--scenario',scenario] : []), ...opts, ...layout,
      ...(omitPrompt ? [] : ['--prompt',prompt]), ...refs.flatMap(ref => ['--ref',ref])]);
    const node = [...scope,'--node-id',checked(field(saved, 'nodeId'), '画布节点编号')];
    const quote = await this.call(['node','quote', ...node]);
    const {credits,reference} = price(quote,false);
    return { model, name, voice, credits, reference, submit: async (): Promise<Job> => {
      const authorization: string[] = [];
      if (credits > 0 || object(quote).confirmationRequired !== false) {
        const approved = await this.call(['node','confirm',...node,'--credit-ceiling',String(credits)]);
        const token = object(approved).creditConfirmationToken;
        if (typeof token !== 'string' || !token) throw new Error('未获得即梦积分授权，未提交生成。');
        authorization.push('--credit-token', token);
      }
      const submitId = randomUUID();
      const submitted = await this.call(['node','run', ...node, ...authorization, '--submit-id',submitId], 90000);
      if (field(submitted,'submitId') !== submitId || rows(submitted).some(row => row.error)) {
        throw new Error('画布未确认提交，任务编号 ' + submitId + '。请勿重复生成。');
      }
      return { kind: action, project: canvas, submitId, node:node.at(-1), model, ratio, seconds, resolution };
    } };
  }

  async retrieve(job: Job, out: string) {
    fs.mkdirSync(out, {recursive: true});
    if (job.kind === 'text') {
      const file = path.join(out,'script.md');
      const data = await this.call(['script','result','--thread-id',checked(job.thread,'剧本线程编号'),
        '--run-id',checked(job.run,'剧本任务编号'),'--wait','90','--out',file],110000);
      if (/fail|cancel|error/i.test(String(object(data).status))) throw new Error('即梦剧本任务失败，请检查原任务。');
      if (!fs.existsSync(file)) {
        const text = object(data).content ?? object(data).markdown ?? object(data).text;
        if (typeof text === 'string' && text.trim()) fs.writeFileSync(file,text,{mode:0o600});
      }
      return fs.existsSync(file) && fs.statSync(file).size ? file : undefined;
    }
    if (this.drama) {
      const data = await this.call(['query-result','--thread-id',checked(job.thread,'线程编号'),'--run-id',checked(job.run,'任务编号'),
        '--wait','90','--out',out + path.sep], 110000);
      if (['failed','error','cancelled'].includes(String(object(data).status))) throw new Error('即梦短剧任务未完成，请查看原任务。');
    } else {
      const scope = ['--project-id',checked(job.project,'画布编号')];
      const data = await this.call(['operation','wait',checked(job.submitId,'任务编号'),...scope,'--timeout','90s'], 110000);
      const resources = object(data).resources;
      const resource = field(resources, 'resourceId');
      if (!resource) {
        if (/fail|cancel|reject/i.test(String(object(data).state))) throw new Error('即梦画布任务未完成，请查看原任务。');
        return;
      }
      job.resource=resource;
      await this.call(['resource','download',resource,...scope,'--output',out], 120000);
    }
    const ext = job.kind === 'audio' ? /\.(mp3|wav|aac|ogg|m4a|flac)$/i : job.kind === 'model3d' ?
      /\.(glb|gltf|obj|fbx|zip|usdz)$/i : job.kind === 'video' ? /\.(mp4|mov|webm|m4v)$/i : /\.(png|jpe?g|webp|avif)$/i;
    for (const item of fs.readdirSync(out, {withFileTypes:true})) {
      if (!item.isFile() || !ext.test(item.name)) continue;
      const file = path.join(out, item.name);
      if (fs.statSync(file).size > 0) return file;
    }
  }

  async fetchAsset(project:string,resource:string,kind:Asset['kind'],out:string) {
    fs.mkdirSync(out,{recursive:true});
    await this.call(['resource','download',resource,'--project-id',project,'--output',out],120000);
    const format=kind==='video'?/\.(mp4|mov|webm|m4v)$/i:kind==='image'?/\.(jpg|jpeg|webp|png)$/i:/\.(mp3|wav|m4a|ogg|aac|flac)$/i;
    const item=fs.readdirSync(out,{withFileTypes:true}).find(it=>it.isFile() && format.test(it.name));
    return item && path.join(out,item.name);
  }
}
