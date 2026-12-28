import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentQuotaGroup, QuotaReading } from '../../shared/agent-quota.js';
import { contactAgentId } from '../../shared/shared-providers.js';
import { PROVIDERS } from '../../shared/provider-directory.js';
import { getRawCredential } from '../agent-credentials.js';
import { providerSettings, sharedProviderById } from '../shared-providers.js';
import { readCodexQuota } from './codex-quota.js';
import { claudeQuotaEnv, readClaudeQuota, readAntigravityQuota, readDeepSeekBalance } from './quota-cli.js';
import { readOpenCodeQuota, readQoderQuota, readWorkbuddyQuota } from './quota-accounts.js';
import { readZcodeQuota } from './zcode-quota.js';
import { kimiAccount, miniMaxAccount, planReader, providerReader, quotaIdentity } from './provider-quota.js';
import type { AgentInfo } from './types.js';

type Report = { reading: QuotaReading; accountLabel?: string; source?: string };
type Job = Omit<AgentQuotaGroup, 'reading' | 'checkedAt'> & {
  accountId: string;
  queryId?: string;
  read: () => Promise<QuotaReading | Report>;
};
type Snapshot = Report & { checkedAt: string };
const cache = new Map<string, Snapshot>();
const inFlight = new Map<string, Promise<Snapshot>>();

function readOnce(job: Job, refresh: boolean, passive: boolean) {
  const id = job.queryId ? job.accountId + ':' + job.queryId : job.accountId;
  const saved = cache.get(id);
  if (!refresh && saved && Date.parse(saved.checkedAt) > Date.now() - (saved.reading.state === 'available' ? 90000 : 15000)) {
    return Promise.resolve(saved);
  }
  const key = id + (passive ? ':passive' : '');
  const running = inFlight.get(id) ?? inFlight.get(key);
  if (running) return running;
  const task = Promise.resolve().then(job.read).then(result => 'reading' in result ? result : {reading:result})
    .catch((): Report => ({reading:{state:'read-failed', detail:'暂时无法从额度来源读到数据。'}}))
    .then(report => {
      const value = {...report,checkedAt:new Date().toISOString()};
      if (!passive || value.reading.state === 'available') cache.set(id,value);
      if (cache.size > 256) cache.delete(cache.keys().next().value!);
      return value;
    }).finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

function stamp(...parts: string[]) {
  const file = join(...parts);
  return [file,statSync(file,{throwIfNoEntry:false})?.mtimeMs];
}

function nativeJob(agent: AgentInfo, passive: boolean): Job | undefined {
  const {id} = agent;
  function job(accountLabel: string, source: string, key: unknown, read: Job['read']): Job {
    return {id:id+'-active-account', agentIds:[id], accountLabel, source, accountId:quotaIdentity(id,key),read};
  }
  switch (id) {
    case 'claude': {
      const {configDir,env} = claudeQuotaEnv();
      const origin = URL.parse(env.ANTHROPIC_BASE_URL ?? '')?.origin;
      const key = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
      if (origin === 'https://api.deepseek.com' && key) return {
        ...job('DeepSeek API','DeepSeek API 余额',null,()=>readDeepSeekBalance(key)),
        accountId:quotaIdentity(origin,key),kind:'api',
      };
      return job('Anthropic','Claude Code /usage',[origin,key,stamp(configDir,'.credentials.json')],()=>readClaudeQuota(passive));
    }
    case 'antigravity': return job('Google Antigravity','Antigravity CLI /usage',
      stamp(homedir(),'.gemini','antigravity-cli','oauth_creds.json'),()=>readAntigravityQuota(agent.status.binaryPath,passive));
    case 'workbuddy': return job('腾讯 WorkBuddy','WorkBuddy 账号',
      ['workbuddy-desktop.info','workbuddy-desktop-ai.info'].map(file=>stamp(process.env.LOCALAPPDATA || homedir(),
        'CodeBuddyExtension','Data','Public','auth',file)), readWorkbuddyQuota);
    case 'qoder': case 'qoder-cn': return job(id === 'qoder' ? 'Qoder 国际站' : 'Qoder 中国站','Qoder 账号额度',
      id === 'qoder' ? process.env.QODER_USAGE_COOKIE : process.env.QODER_CN_USAGE_COOKIE,()=>readQoderQuota(id === 'qoder-cn',passive));
    case 'zcode': return job('智谱 Coding Plan','ZCode 当前登录账号',stamp(process.env.ZCODE_DATA_BASE_DIR || homedir(),'.zcode','v2'),readZcodeQuota);
    case 'opencode': return job('OpenCode','OpenCode 模型服务商',stamp(process.env.XDG_DATA_HOME || join(homedir(),'.local','share'),'opencode','auth.json'),readOpenCodeQuota);
    case 'kimicli': case 'minimax-code': {
      const kimi = id === 'kimicli';
      const account = kimi ? kimiAccount() : miniMaxAccount();
      const name = kimi ? 'Kimi Code' : 'MiniMax M Plan';
      const read = account && planReader(account.origin,account.key);
      if (read && account) return {...job(name,name,null,read), accountId:quotaIdentity(account.origin,account.key)};
      return job(name,name,null,async()=>({state:'needs-login',detail:kimi ?
        '需要受支持的 Kimi Code 登录或 KIMI_CODE_API_KEY。' :
        '需要 M Plan 密钥 MINIMAX_CODING_API_KEY。国际站请同时指定 MINIMAX_BASE_URL。'}));
    }
  }
  const direct = PROVIDERS.find(p=>p.id===id);
  if (direct && agent.kind === 'http') {
    const saved = getRawCredential(id);
    const origin = URL.parse(saved.baseUrl || direct.baseUrl)?.origin;
    const key = saved.key || (!saved.baseUrl && process.env[direct.keyEnv]);
    if (!origin || !key) return;
    const read = origin === 'https://api.deepseek.com' ? ()=>readDeepSeekBalance(key) : planReader(origin,key);
    if (read) return {...job(direct.name, direct.name, null,read),accountId:quotaIdentity(origin,key),kind:'api'};
  }
}

export async function readAgentQuotaGroups(
  agents: AgentInfo[], refresh: boolean, onGroup?: (group: AgentQuotaGroup) => void,
  options: { dashboard?: boolean; passive?: boolean; onAccount?: (agent: string, accountId: string) => void } = {},
): Promise<AgentQuotaGroup[]> {
  const passive = !!options.passive;
  const groups = new Map<string,Job>();
  const settings = providerSettings();
  const bound = new Set(Object.keys(settings.bindings));
  function append(job: Job) {
    const known = groups.get(job.accountId);
    if (!known) groups.set(job.accountId,job);
    else {
      known.agentIds = [...new Set([...known.agentIds,...job.agentIds])];
      known.active = known.agentIds.length > 0;
      known.accountLabel = [...new Set([known.accountLabel,job.accountLabel])].join('、');
      if (job.queryId && !known.queryId) {
        known.queryId = job.queryId;
        known.read = job.read;
        known.providerId = job.providerId;
      }
    }
  }
  if (options.dashboard) for (const view of settings.providers) {
    const p = sharedProviderById(view.id);
    if (!p) continue;
    const origin = URL.parse(p.baseUrl)?.origin;
    if (!origin || origin === 'null') continue;
    const ids = agents.filter(a=>a.id === contactAgentId(p.id) ||
      Object.entries(settings.bindings).some(([id,b])=>id===a.id && b?.providerId===p.id)).map(a=>a.id);
    if (passive && !ids.length) continue;
    append({id:'service-'+p.id,agentIds:ids,accountLabel:p.name,accountId:quotaIdentity(origin,p.key),
      queryId:p.balanceQuery && quotaIdentity(p.balanceQuery,p.authType,p.protocol),
      active:ids.length>0,providerId:p.id,source:new URL(origin).hostname,kind:'api',read:providerReader(p)});
  }
  const tasks: Promise<AgentQuotaGroup>[] = [];
  const codexAgentIds = agents.filter(agent => agent.sdkProvider === 'codex' && !bound.has(agent.id)).map(agent => agent.id);
  if (codexAgentIds.length) {
    const accountId = quotaIdentity(stamp(process.env.CODEX_HOME || join(homedir(),'.codex'),'auth.json'));
    for (const id of codexAgentIds) options.onAccount?.(id,accountId);
    tasks.push(readCodexQuota(refresh,accountId).then(result => ({
      id:'codex-active-account', agentIds:codexAgentIds, accountLabel:'ChatGPT', accountId,source:'Codex App Server',...result,
    })));
  }
  for (const agent of agents) {
    if (bound.has(agent.id) || codexAgentIds.includes(agent.id)) continue;
    const job = nativeJob(agent,passive);
    if (job) append(job);
  }
  for (const job of groups.values()) {
    for (const id of job.agentIds) options.onAccount?.(id,job.accountId);
    const {read: _read,queryId: _queryId,...info} = job;
    tasks.push(readOnce(job,refresh,passive).then(report=>({...info,...report})));
  }
  return Promise.all(tasks.map(async task => {
    const group = await task;
    onGroup?.(group);
    return group;
  }));
}
