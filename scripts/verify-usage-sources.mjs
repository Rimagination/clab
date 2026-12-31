import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { quotaLeft } from '../server/assistant/routing.ts';
import { parseAntigravityQuota, parseClaudeQuota, parseQoderTerminal } from '../server/agents/quota-cli.ts';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { QuotaHistory } from '../shared/quota-pace.ts';
import { LocalReceipts } from '../server/library/local-usage.ts';
import { kimiUsage, miniMaxUsage, balanceReading } from '../server/agents/provider-quota.ts';
import { saveProvider, validateBalanceQuery } from '../server/shared-providers.ts';
import { readAgentQuotaGroups } from '../server/agents/quota-registry.ts';
import { refreshUsageFiles } from '../server/library/usage-files.ts';
import { readUsageDashboard } from '../server/usage-dashboard.ts';
import { libraryDb } from '../server/library/store.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const now = Date.now();
const reset = new Date(now + 3600000).toISOString();
const group = (reading, minute = 0, accountId = 'a') => ({
  id: 'antigravity-active-account', agentIds: ['antigravity'], accountId,
  accountLabel: 'Google', checkedAt: new Date(now + minute * 60000).toISOString(), reading,
});
const text = rows => parseAntigravityQuota(rows.map(([name,n]) =>
  [name, 'Five Hour Limit Remaining', n+'%', reset].join('\t')).join('\n'));
const history = new QuotaHistory();
function record(rows, minute, account) {
  const value = group(text(rows), minute, account);
  history.record(value);
  return history.get(value.reading.pools[0].windows[0]);
}
record([['A',92],['B',60]],0);
record([['A',90],['B',60]],1);
assert.equal(record([['B',60],['A',87]],2).risk, false, 'reordering cannot join two different pools');
assert.equal(record([['A',45]],3,'different').perHour, undefined);
const mixed = group(text([['Gemini',0],['Claude / GPT',82]]));
assert.equal(quotaLeft(mixed, now, 'claude-sonnet-4'), 82);
assert.equal(quotaLeft(mixed, now, 'gemini-3-pro'), 0);
assert.equal(quotaLeft(mixed, now, 'unknown'), null);
assert.equal(quotaLeft(mixed, now + 181000, 'claude-sonnet-4'), null);
const receipts = new LocalReceipts();
function start(id) {
  receipts.codex({type:'event_msg',payload:{type:'task_started',turn_id:String(id)}});
  receipts.user(id,now);
}
function count(total,last) {
  receipts.codex({type:'event_msg',payload:{type:'token_count',info:{
    total_token_usage:{total_tokens:total,input_tokens:total-10,output_tokens:10},
    last_token_usage:last ? {total_tokens:last} : null,
  }}});
}
start(0);
count(100,100);count(100,100);count(125);count(135,10);
assert.equal(receipts.turns.get(0).tokens, 135);
start(1);count(222);
assert.equal(receipts.turns.get(1)?.tokens, undefined, 'no cross-turn inference');
count(50);
assert.equal(receipts.turns.get(1)?.tokens, undefined, 'no negative deltas');
start(2);count(75,25);
receipts.codex({type:'token_usage_record',payload:{turn_id:'2',turn_token_usage:{total_tokens:30}}});
count(82,7);
assert.equal(receipts.turns.get(2).tokens,30,'authoritative snapshot supersedes the legacy stream');
receipts.codex({type:'token_usage_record',payload:{turn_id:'1',turn_token_usage:{total_tokens:999}}});
assert.equal(receipts.turns.get(2).tokens,30,'a late snapshot cannot replace another turn');
console.log('PASS account isolation, quota scopes, reordering and cumulative receipts');
const pools = parseAntigravityQuota(JSON.stringify({command:{name:'usage',data:{groups:[
  {name:'Gemini',buckets:[{id:'weekly-1',window:'weekly',remaining_fraction:0,reset_time:reset}]},
  {name:'Claude / GPT',buckets:[{id:'5h-2',window:'5h',remaining_fraction:.82,reset_time:reset}]},
]}}}));
assert.equal(quotaLeft(group(pools),now,'claude-opus'),82);
assert.equal(quotaLeft(group(pools),now,'gemini'),0);
assert.equal(parseAntigravityQuota('{"command":').state,'no-data');
const qoder = parseQoderTerminal([
  'Qoder CLI · Usage Status', 'Plan Expires At: Jan 12, 2027, 00:00:00 GMT+8',
  'Plan Credits Used: 1,200/2,000', 'Add-on Credits Used: 20/100', 'Org Resource Package: N/A',
].join('\n'));
assert.equal(qoder.state, 'available');
assert.deepEqual(qoder.pools.map(p => [p.credits, p.windows[0].limitCount, p.windows[0].remainingPercent]),
  [['800', 2000, 40], ['80', 100, 80]]);
assert.equal(qoder.pools[0].windows[0].boundary, 'expires');
assert.equal(qoder.pools[0].windows[0].resetsAt, '2027-01-11T16:00:00.000Z');
assert.equal(qoder.pools[1].windows[0].resetsAt, null);
assert.equal(parseQoderTerminal('套餐额度使用：100/100').pools[0].credits, '0');
assert.equal(parseQoderTerminal('Do you trust the files in this folder?').state, 'needs-workspace-trust');
assert.equal(parseQoderTerminal('Loading...').state, 'read-failed');
const cli = parseClaudeQuota('Current week (Opus only)\n100% used\nCurrent week (Sonnet only)\n15% used');
assert.equal(quotaLeft(group(cli),now,'claude-sonnet-4'),85);
assert.equal(quotaLeft(group(cli),now,'claude-opus-4'),0);
const claude=group({state:'available',pools:[{windows:[
  {remainingPercent:35}, {remainingPercent:0,models:['sonnet']}, {remainingPercent:82,models:['opus']},
]}]});
assert.equal(quotaLeft(claude,now,'claude-sonnet-4'),0);
assert.equal(quotaLeft(claude,now,'claude-opus-4'),35);
const kimi = kimiUsage({usages:{limit_5h:{used_ratio:.25,reset_time:reset},limit_month_total:{used_ratio:1,reset_time:reset}},
  limits:[{window:{duration:300,timeUnit:'TIME_UNIT_MINUTE'},detail:{limit:'100',remaining:'70',resetTime:reset}}]});
assert.deepEqual(kimi.pools[0].windows.map(w=>w.remainingPercent),[70,0]);
assert.equal(quotaLeft(group(kimi),now),0);
const mini=miniMaxUsage({model_remains:[{model_name:'general',current_interval_used_percent:'23%',
  current_interval_status:1,end_time:now+3600000,current_weekly_status:3}]});
assert.deepEqual(mini.pools[0].windows.map(w=>w.remainingPercent),[77]);
assert.equal(balanceReading({data:{value:'0'}},'data.value','CNY').pools[0].balance.amount,0);
assert.equal(balanceReading({data:{value:'not a balance'}},'data.value','USD').state,'no-data');
for(const path of ['//other.example/key','https://other.example/','/../escape','/key?secret=x','/a%2f..']) {
  assert.throws(()=>validateBalanceQuery('https://fixture.example',{path,field:'data.balance',currency:'CNY'}));
}
const account={name:'A',baseUrl:'https://fixture.example/v1',protocol:'openai-chat-completions',key:'fixture-key-a',model:'fixture'};
const a=saveProvider(account);
const b=saveProvider({...account,name:'B'});
const c=saveProvider({...account,name:'C',key:'fixture-key-b'});
const groups=await readAgentQuotaGroups([a,b,c].map(p=>({id:'custom-shared-'+p.id,kind:'http'})),true,undefined,{dashboard:true});
assert.deepEqual(groups.map(g=>g.agentIds.length).sort(),[1,2]);
assert.equal(JSON.stringify(groups).includes('fixture-key'),false);
assert.notEqual(groups[0].accountId,groups[1].accountId);
const originalRequest = https.request, proxy = process.env.HTTPS_PROXY;
const requests = [];
try {
  process.env.HTTPS_PROXY='http://127.0.0.1:1';
  https.request = (url, options, callback) => {
    requests.push([url.href, options.headers.authorization]);
    const req = new EventEmitter();
    req.end = () => callback(Object.assign(Readable.from(['{"data":{"balance":7,"cash":2}}']),{statusCode:200}));
    return req;
  };
  const readGroups = () => readAgentQuotaGroups([a,b].map(p=>({id:'custom-shared-'+p.id,kind:'http'})),false,undefined,
    {dashboard:true,passive:true});
  for (const [field,amount] of [['balance',7],['cash',2]]) {
    const query = {path:'/user/balance',field:'data.'+field,currency:'CNY'};
    const view = saveProvider({...account, name:'B',balanceQuery:query},b.id);
    assert.deepEqual(view.balanceQuery,query);
    assert.equal('key' in view,false);
    const [value,duplicate] = await Promise.all([readGroups(),readGroups()]);
    assert.equal(value.length,1);
    assert.equal(value[0].reading.pools[0].balance.amount,amount);
    assert.equal(value[0].checkedAt,duplicate[0].checkedAt);
  }
  assert.deepEqual(requests, Array(2).fill(['https://fixture.example/user/balance','Bearer fixture-key-a']));
  assert.equal(saveProvider({...account,name:'B',balanceQuery:null},b.id).balanceQuery,undefined);
  assert.equal((await readGroups())[0].reading.state,'external-provider');
} finally {
  https.request = originalRequest;
  if (proxy === undefined) delete process.env.HTTPS_PROXY;
  else process.env.HTTPS_PROXY = proxy;
}
console.log('PASS native JSON, shared account dedup, model pools and balance isolation');

const home=process.env.CLAB_DATA_DIR;
function fixture(path,data) {
  const target=join(home,path);
  mkdirSync(dirname(target),{recursive:true});
  writeFileSync(target,JSON.stringify({...data,content:'unrelated private text'}));
}
fixture('.kimi-code/sessions/work/test/agents/main/wire.jsonl',{type:'usage.record',usageScope:'turn',time:now,usage:{inputOther:10,inputCacheRead:5,output:5}});
const copilot={type:'session.usage_record',id:'req',timestamp:new Date(now).toISOString(),data:{usage:{model:'model',inputTokens:13,cacheReadTokens:3,outputTokens:7}}};
fixture('.copilot/session-state/one/events.jsonl',copilot);
fixture('.gemini/tmp/fixture/chats/session-one.json',{sessionId:'gem',messages:[{id:'gem1',type:'gemini',timestamp:now,tokens:{input:12,output:5,thoughts:3,total:20}}]});
fixture('.gemini/tmp/fixture/chats/session-one.jsonl',{session_id:'gem',timestamp:now,stats:{models:{test:{tokens:{prompt:80,candidates:10}}}}});
fixture('.qwen/projects/fixture/chats/q.jsonl',{type:'assistant',timestamp:now,usageMetadata:{promptTokenCount:15,cachedContentTokenCount:8,candidatesTokenCount:5}});
fixture('.local/share/opencode/storage/message/s/m.json',{id:'msg',role:'assistant',time:{created:now},tokens:{input:13,output:5,cache:{read:2}},cost:.25});
mkdirSync(join(home,'.hermes'),{recursive:true});
const db=new DatabaseSync(join(home,'.hermes/state.db'));
db.exec('CREATE TABLE sessions (id TEXT,model TEXT,started_at REAL,input_tokens INTEGER,output_tokens INTEGER)');
db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)').run('s','test',now/1000,15,5);
db.exec('CREATE TABLE session_model_usage (session_id TEXT,model TEXT,input_tokens INTEGER,output_tokens INTEGER,actual_cost_usd REAL)');
db.prepare('INSERT INTO session_model_usage VALUES(?,?,?,?,?)').run('s','test',15,5,.5);
db.close();
for(let i=0;i<2;i++) assert.equal(await refreshUsageFiles(home),true);
assert.equal(JSON.stringify(libraryDb().prepare('SELECT * FROM usage_files').all()).includes('unrelated private text'),false);
for (const period of ['day','week','month']) {
  const view=readUsageDashboard(90,undefined,undefined,now+1,'agent',undefined,'local',period);
  assert.equal(view.total,6);
  assert.equal(view.analysis.summary.metrics.tokens.value,120);
  assert.equal(view.analysis.summary.metrics.requests.value,5);
  assert.equal(view.analysis.summary.metrics.cost.value,.5);
  assert.equal(view.analysis.summary.estimatedCostUsd,.25);
  assert.equal(view.analysis.groups.length,6);
  assert.equal(view.analysis.groups.flatMap(s=>s.buckets).filter(Boolean).length,6);
  const boundaries = view.analysis.starts.map(ms=>new Date(ms));
  assert.ok(boundaries.every(d=>d.getHours()===0 && d.getMinutes()===0));
  if (period === 'week') assert.ok(boundaries.every(d=>d.getDay()===1));
  if (period === 'month') assert.ok(boundaries.every(d=>d.getDate()===1));
}
const leap = readUsageDashboard(90,undefined,undefined,new Date(2024,2,15).getTime(),'agent',undefined,'local','month');
assert.deepEqual(leap.analysis.starts.map(ms=>new Date(ms).getMonth()),[11,0,1,2]);
console.log('PASS six usage sources, idempotent sync, daily, weekly and monthly aggregations');
