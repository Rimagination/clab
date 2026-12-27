import type { Express } from 'express';
import { createHash } from 'node:crypto';
import db, { getMessage, getMessagesBySession, getSession, withTransaction, type DbMessage } from './db.js';
import { localManagement } from './local-access.js';
import { registry } from './agents/registry.js';
import { assistantTaskSnapshot } from './assistant/task-tree.js';
import { isSessionWorkActive } from './run-hub.js';
import { isProjectTaskSessionReserved } from './project-task-runs.js';
import { sessionMoving } from './workspace-activity.js';
import { mayEnterScheduleSession } from './schedule-receipts.js';
import { turnChangedPathsForMessage } from './turn-files.js';
import { redactForStorage } from './kb/redact.js';
import { commitChild, downstream, eligibleMember, groupNode, groupTasks, groupedOutputs, outputs, toolBlocks, transcriptEntry, type Track } from './child-records.js';
import type { ChildDetail, ChildNode, ChildEntry } from '../shared/child-chats.js';

const base = '/api/child-chats';
const nativeId = (msg: string, tool: string) => 'native-'+createHash('sha256').update(JSON.stringify([msg,tool])).digest('hex');
const safe = (input: unknown) => typeof input === 'string' ? redactForStorage(input).text : '';

// Index only containers with actual tool IDs, never assistant prose or hidden reasoning.
// Store references in SQLite. Each modified message is inspected once, including old histories.
function installIndex() {
  const fresh = !db.prepare("SELECT name FROM sqlite_master WHERE name='child_native_queue'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS child_native_queue(message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS child_native(id TEXT PRIMARY KEY,message TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      tool TEXT NOT NULL,parent TEXT,label TEXT,state TEXT);
    CREATE INDEX IF NOT EXISTS child_native_message ON child_native(message);
    CREATE TRIGGER IF NOT EXISTS child_native_new AFTER INSERT ON messages
      WHEN NEW.role='assistant' AND NEW.blocks LIKE '%"toolId"%'
      BEGIN INSERT OR IGNORE INTO child_native_queue VALUES(NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS child_native_changed AFTER UPDATE OF blocks ON messages WHEN NEW.role='assistant'
      BEGIN INSERT OR IGNORE INTO child_native_queue VALUES(NEW.id); END;`);
  if (fresh) db.exec(`INSERT OR IGNORE INTO child_native_queue SELECT id FROM messages WHERE role='assistant' AND blocks LIKE '%"toolId"%'`);
}
function indexTools() {
  const insert = db.prepare('INSERT OR REPLACE INTO child_native VALUES (?,?,?,?,?,?)');
  const dirty = db.prepare('SELECT message FROM child_native_queue').all() as {message:string}[];
  for (const {message} of dirty) {
    const row = getMessage(message);
    if (!row) continue;
    const blocks = toolBlocks(row);
    const parents = new Set(blocks.map(t=>t.parentToolId).filter(Boolean));
    db.prepare('DELETE FROM child_native WHERE message=?').run(message);
    for (const tool of blocks) {
      if (!parents.has(tool.toolId) && !/^(task|agent|spawn_agent|spawnAgent|subagent|delegate_task)$/i.test(tool.name)) continue;
      const label = safe(tool.input?.description || tool.input?.title || tool.input?.task || tool.input?.prompt || tool.input?.message);
      insert.run(nativeId(message,tool.toolId),message,tool.toolId,tool.parentToolId || null,
        label.trim().slice(0,120) || tool.name,tool.isError || tool.status==='failed' ? 'failed' : tool.status==='cancelled'?'stopped':
          ['running','pending','interrupted'].includes(tool.status) ? 'interrupted':'finished');
    }
    db.prepare('DELETE FROM child_native_queue WHERE message=?').run(message);
  }
}
interface Native { id:string; message:string; tool:string; parent:string; label:string; state:ChildNode['status'];
  session_id:string; created_at:string; agent:string; track:string|null }
function list(detailId?:string) {
  indexTools();
  const nodes = new Map<string,ChildNode>();
  const pins = new Set((db.prepare('SELECT id FROM child_pins').all() as {id:string}[]).map(row=>row.id));
  const delegated = assistantTaskSnapshot(!!detailId);
  const count = db.prepare(`SELECT count(*) AS n, MAX(created_at) AS updated FROM messages
    WHERE session_id=? AND role='assistant' AND id NOT LIKE 'child-note-%'`);
  const latest = db.prepare(`SELECT id FROM messages WHERE session_id=? AND role='assistant'
    AND id NOT LIKE 'child-note-%' ORDER BY created_at DESC,rowid DESC LIMIT 1`);
  const adopted = db.prepare('SELECT source FROM child_adoptions WHERE parent=? AND child=? ORDER BY rowid DESC LIMIT 1');
  for (const task of delegated.tasks) {
    const session = getSession(task.id)!;
    const row = count.get(task.id) as {n:number;updated:string};
    const selected = adopted.get(task.parentId,task.id) as {source:string}|undefined;
    const last = latest.get(task.id) as {id:string}|undefined;
    nodes.set(task.id,{id:task.id,parentId:task.parentId,sessionId:task.id,title:task.title,agentId:task.agentId,
      kind:'delegated',status:task.status,waiting:task.waiting,waitingId:task.waitingId,
      version:JSON.stringify([task.version,selected?.source,row.n,last?.id]),
      updated:row.updated || session.updated_at,count:row.n,pinned:!!session.pinned,
      changed:task.status==='finished' && !!last && (row.n>1 || !!selected) && selected?.source!==last.id});
  }
  const groups = groupTasks();
  const families = new Map<string,Track[]>();
  for (const row of groups) {
    const family = families.get(row.origin) ?? [];
    family.push(row);
    families.set(row.origin,family);
  }
  const active = new Map<string,boolean>();
  const busy = (id:string) => {
    if (!active.has(id)) active.set(id,isSessionWorkActive(id));
    return !!active.get(id);
  };
  const replies = groupedOutputs();
  for (const t of groups) {
    const versions = replies.get(t.id) ?? [];
    // Legacy debate turns remain addressable. Hide only unpinned, unmodified
    // auto-generated speeches in the sidebar, never a correction or an assignment.
    if (!detailId && !pins.has(t.id) && versions.length === 1 && versions[0].discussionSpeech &&
        /^discussion-(open|question|answer)-\d+$/.test(t.task)) continue;
    const node = groupNode(t,families.get(t.origin)!,busy(t.session),versions);
    node.pinned = pins.has(t.id);
    nodes.set(t.id,node);
  }
  const records = db.prepare(`SELECT n.*, m.session_id, m.created_at, COALESCE(m.author_agent_id,s.agent_id,'') AS agent,o.track
    FROM child_native n JOIN messages m ON m.id=n.message JOIN sessions s ON s.id=m.session_id
    LEFT JOIN child_outputs o ON o.message=m.id WHERE s.archived_at IS NULL ORDER BY m.created_at DESC`).all() as unknown as Native[];
  const native = new Map(records.map(row=>[row.id,row]));
  for (const row of records) {
    const fallback = row.track && nodes.has(row.track) ? row.track : row.session_id;
    const parent = row.parent && nativeId(row.message,row.parent);
    let target = native.get(parent);
    const seen = new Set([row.id]);
    while (target) {
      if (seen.has(target.id) || seen.size>32) { seen.clear(); break; }
      seen.add(target.id);
      target = target.parent ? native.get(nativeId(row.message,target.parent)):undefined;
    }
    nodes.set(row.id,{id:row.id,sessionId:row.session_id,parentId:seen.size && native.has(parent) ? parent:fallback,
      kind:'native',agentId:row.agent,title:row.label,updated:row.created_at,version:row.id,
      status:row.state==='interrupted' && busy(row.session_id)?'running':row.state,count:1,readonly:true,pinned:pins.has(row.id)});
  }
  // Apply display changes after resolving relationships. Removing one entry
  // must not hide its descendants or change the group's dependency graph.
  for (const row of db.prepare('SELECT id,title,removed FROM child_display').iterate()) {
    const node = nodes.get(String(row.id));
    if (!node || node.kind === 'delegated') continue;
    if (row.removed) nodes.delete(node.id);
    else if (row.title) node.title = String(row.title);
  }
  const names = new Map<string,string>();
  for (const node of nodes.values()) {
    if (node.kind === 'native' && !nodes.has(node.parentId)) node.parentId = node.sessionId;
    if (!names.has(node.agentId)) names.set(node.agentId,registry.get(node.agentId)?.name || node.agentId);
    node.memberName = names.get(node.agentId);
  }
  return {nodes,delegated,native,groups,families};
}

function entry(m:DbMessage):ChildEntry {
  const record = transcriptEntry(m);
  if (m.role==='assistant') record.files = turnChangedPathsForMessage(m.session_id,m.id);
  return record;
}
function resolveChild(id:string) {
  const data = list(id);
  const node = data.nodes.get(id);
  if (!node) return;
  const parentId = node.kind==='delegated' ? node.parentId : node.sessionId;
  const parent = getSession(parentId);
  if (!parent || parent.archived_at) return;
  const item:ChildDetail = {node,parentTitle:parent.title,entries:[],dependencies:[],affected:[],canAdopt:false,canCorrect:false};
  const track = data.groups.find(t=>t.id===id);
  let source: DbMessage | undefined;
  const busy = isSessionWorkActive(parent.id) || sessionMoving(parent.id) ||
    isProjectTaskSessionReserved(parent.id) || !mayEnterScheduleSession(parent.id,undefined);
  if (track) {
    const family = data.families.get(track.origin)!;
    const records = outputs(track.id);
    const original = getMessage(track.origin);
    if (!original || original.session_id!==parent.id) return;
    item.entries.push(entry(original));
    for (const [i,r] of records.entries()) {
      const request = getMessage(r.request);
      const reply = getMessage(r.message);
      if (request && request.id!==original.id && request.session_id===parent.id) item.entries.push(entry(request));
      if (reply?.session_id===parent.id) {
        item.entries.push({...entry(reply),revision:i+1});
        source = r.valid ? reply:undefined;
      }
    }
    item.acceptance = track.criteria;
    const related = ({id}:Track) => {
      const row = data.nodes.get(id);
      return row ? [{id,title:row.title}] : [];
    };
    item.dependencies = family.filter(t=>JSON.parse(track.dependencies).includes(t.task)).flatMap(related);
    item.affected = downstream(track,family).flatMap(related);
    item.agents = JSON.parse(parent.agent_ids || '[]').filter((agent:string)=>eligibleMember(parent,agent,track))
      .map((agent:string)=>({id:agent,name:registry.get(agent)?.name ?? agent}));
    item.canAdopt = !node.readonly && !!source && !busy && !node.blocked && node.status==='pending';
    item.canCorrect = !node.readonly && !!item.agents?.length && !busy && !node.blocked;
    item.notice = node.readonly?'此任务由专用流程管理，可把修改要求带回发起会话。':
      busy?'本群正在执行，结束后可以修订。':node.blocked || track.issue ||
      (node.status==='stale'?'上游交付已变更，请根据最新版本重做本项。':undefined);
  } else if (node.kind==='delegated') {
    const task = data.delegated.tasks.find(t=>t.id===id)!;
    item.task = task;
    item.agents = data.delegated.agents;
    const messages = getMessagesBySession(id);
    const notes = new Set(messages.filter(m=>m.id.startsWith('child-note-')).map(m=>m.id));
    let n = 0;
    for (const m of messages) {
      const record = entry(m);
      if (m.role==='assistant' && !notes.has(m.id)) record.revision=++n;
      item.entries.push(record);
    }
    source = messages.filter(m=>!notes.has(m.id)).at(-1);
    const selected = db.prepare('SELECT source FROM child_adoptions WHERE parent=? AND child=? ORDER BY rowid DESC LIMIT 1')
      .get(parent.id,id) as {source:string}|undefined;
    node.adopted = item.entries.find(e=>e.id===selected?.source)?.revision;
    item.canCorrect = true;
    item.canAdopt = !busy && node.status==='finished' && source?.role==='assistant' && !!source.content.trim() &&
      source.id!==selected?.source && !isSessionWorkActive(id);
    if (busy) item.notice='上级正在执行，结束后可以把交付同步到上级。';
  } else {
    const ref = data.native.get(id)!;
    const m = getMessage(ref.message);
    if (!m || m.session_id!==parent.id) return;
    const blocks = toolBlocks(m);
    const tool = blocks.find(b=>b.toolId===ref.tool);
    if (!tool) return;
    const steps = blocks.filter(b=>b.parentToolId===ref.tool);
    const request = safe(tool.input?.prompt || tool.input?.message || tool.input?.task || tool.input?.description);
    if (request) item.entries.push({id:m.id+'-assignment',role:'user',text:request,time:m.created_at});
    const record = transcriptEntry(m,steps);
    record.text = safe(tool.output) || '厂商未返回独立正文。';
    if (tool.outputTruncated) record.text += '（厂商仅提供部分输出）';
    item.entries.push(record);
    item.notice = '只读记录。仅展示厂商返回的指派、工具活动和结果。可把纠正要求带回发起会话。';
  }
  return {item,parent,track,source,ref:data.native.get(id)};
}

export function registerChildChats(app: Express) {
  installIndex();
  app.use(base,localManagement);
  app.get(base,(_req,res)=>res.json({nodes:[...list().nodes.values()]}));
  app.get(base+'/:id',(req,res)=>{
    const record = resolveChild(req.params.id);
    if (!record) return res.status(404).json({error:'子对话已归档、删除或不再属于本次委派。'});
    res.json(record.item);
  });
  app.post(base+'/:id/:action',(req,res)=>{
    const record = resolveChild(req.params.id);
    if (!record) return res.sendStatus(404);
    const {item,parent,source,track,ref}=record;
    const {node}=item;
    if (node.version !== req.body?.version || req.body?.parentId!==node.parentId)
      return res.status(409).json({error:'记录已经更新，请重新核对。'});
    const message = ref?.message ?? track?.origin;
    if (message && node.kind !== 'delegated' && ['rename','delete'].includes(req.params.action)) {
      const remove = req.params.action === 'delete';
      const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
      if (!remove && (!title || title.length > 120)) return res.status(400).json({error:'子对话名称应为 1 至 120 个字符。'});
      if (remove && isSessionWorkActive(parent.id)) return res.status(409).json({error:'请先等待当前任务结束。'});
      withTransaction(() => {
        db.prepare('INSERT OR REPLACE INTO child_display(id,message,title,removed) VALUES(?,?,?,?)')
          .run(node.id,message,remove ? null : title,Number(remove));
        if (remove) db.prepare('DELETE FROM child_pins WHERE id=?').run(node.id);
      });
      return res.json({ok:true});
    }
    if (req.params.action==='pin' && node.kind!=='delegated' && typeof req.body.pinned==='boolean') {
      if (req.body.pinned) db.prepare('INSERT OR REPLACE INTO child_pins(id,session,message) VALUES(?,?,?)')
        .run(node.id,parent.id,ref?.message ?? track?.origin ?? null);
      else db.prepare('DELETE FROM child_pins WHERE id=?').run(node.id);
      return res.json({ok:true});
    }
    if (req.params.action!=='adopt' || !item.canAdopt || !source)
      return res.status(409).json({error:'交付尚未完成、已采用或上级正在执行，请刷新查看。'});
    res.json(commitChild(parent.id,node,source,track));
  });
}

