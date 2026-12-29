import './lib/temp-data-dir.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { findDef } from '../server/agents/definitions.ts';
import { registerImageRoutes } from '../server/routes/image.ts';
import type { ToolBlock } from '../shared/blocks.ts';
import { CHAT_ATTACHMENT_SEPARATOR } from '../shared/pasted-image.ts';
import { mediaCommand, mediaProblem, nativeMediaPrompt, qoderVideoTasks } from '../shared/media.ts';
import { toolItem } from '../shared/trace.ts';
import { liveToolLabel, describeToolStep } from '../src/trace/stepSummary.ts';
import { zh } from '../src/i18n/zh.ts';

const attachment = CHAT_ATTACHMENT_SEPARATOR + '- D:/example/ref.png';
const reference = mediaCommand('/生图 茶壶' + attachment)!;
assert.equal(reference.action, 'image');
assert.equal(reference.prompt, '茶壶');
assert.ok(nativeMediaPrompt(reference).endsWith(attachment));
assert.equal(mediaProblem(reference, 'codex'), undefined);
assert.equal(mediaProblem(reference, 'codex', { externalModel: true }), 'media.external');
assert.equal(mediaProblem(reference, 'workbuddy', { plan: true }), 'media.plan');
assert.ok(zh['media.plan'].includes(zh['chat.permission.plan']));
assert.equal(mediaProblem(mediaCommand('/生图' + attachment.replaceAll('\n', '\r\n'))!, 'codex'), 'media.missingPrompt');
assert.equal(mediaProblem(mediaCommand('/image' + attachment)!, 'qoder'), 'media.missingPrompt');
assert.equal(mediaProblem(mediaCommand('/cogview' + attachment)!, 'workbuddy'), 'media.textOnly');
assert.equal(mediaCommand('/image-search hello'), undefined);
assert.equal(mediaCommand('解释 /视频'), undefined);
for (const cmd of ['/视频', '/生成视频', '/VIDEO']) {
  const request = mediaCommand(cmd + ' 茶壶')!;
  for (const agent of ['qoder', 'workbuddy']) {
    assert.equal(mediaProblem(request, agent), undefined);
    assert.ok(findDef(agent)?.descriptor.capabilities.includes('video'));
  }
  for (const agent of ['qoder-cn', 'muse-code', 'codex', 'antigravity']) {
    assert.equal(mediaProblem(request, agent), 'media.unverified');
  }
}

const tool = (name: string, output = ''): ToolBlock =>
  ({ name, output, type: 'tool', startedAt: 1, status: 'completed', id: name, toolId: name });
const translate = (key: keyof typeof zh) => zh[key];
for (const [name, label] of [['ImageGen', '生成图像'], ['ImageGeneration', '生成图像'],
  ['VideoGen', '生成视频'], ['VideoGenRetrieve', '查询视频结果']]) {
  const block = tool(name);
  assert.equal(toolItem(block).verb, label);
  assert.equal(toolItem(block).target, '');
  assert.equal(liveToolLabel(block, translate), '正在' + label);
  assert.equal(describeToolStep(block, '', translate), label);
}

const videoId = 'video_01abc';
const submission = tool('VideoGen', 'Video generation submitted! Video ID: ' + videoId + '\nModel: wan30');
const submitted = { role: 'assistant', id: 'first', author_agent_id: 'qoder', blocks: JSON.stringify([submission]) };
const task = (lookup: ToolBlock) => qoderVideoTasks([submitted,
  { role: 'assistant', id: 'next', agentId: 'qoder', blocks: [lookup] }]).get(videoId);
const lookup = { ...tool('VideoGenRetrieve', 'Video generation completed!\nVideo ID: ' + videoId),
  input: { video_id: videoId } };
assert.equal(qoderVideoTasks([{ ...submitted, role: 'user' }]).size, 0);
assert.equal(qoderVideoTasks([{ ...submitted, author_agent_id: 'workbuddy' }]).size, 0);
assert.equal(qoderVideoTasks([{ ...submitted, blocks: [lookup] }]).size, 0);
assert.equal(qoderVideoTasks([submitted]).get(videoId)?.state, 'pending');
assert.equal(task({ ...lookup, status: 'running' })?.state, 'checking');
assert.equal(task({ ...lookup, status: 'failed' })?.state, 'retry');
assert.equal(task({ ...lookup, output: 'Video generation completed!\nVideo ID: video_other' })?.state, 'retry');
assert.deepEqual(task(lookup), { state: 'completed', id: videoId, messageId: 'next' });
const args = findDef('qoder')!.cli!.buildArgs('check', {
  prompt: 'check', sessionId: 'test', resumeToken: 'original', mediaAction: 'retrieve',
});
assert.ok(args.includes('--strict-mcp-config') && args.includes('original'));
assert.deepEqual(args.slice(args.indexOf('--tools')), ['--tools', 'VideoGenRetrieve', '--', 'check']);

const app = express();
app.use(express.json());
registerImageRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const local = globalThis.fetch;
let forwarded = false;
globalThis.fetch = async () => { forwarded = true; throw new Error('Unexpected provider request'); };
try {
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  for (const body of [{ prompt: attachment.trim() }, { prompt: '参考图' + attachment },
    { prompt: '图\r\n\r\n[附件]\r\n- D:/example/a.png' }, { prompt: '图', attachments: ['ref.png'] }]) {
    const res = await local('http://127.0.0.1:' + addr.port + '/api/image', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /仅支持文字/);
  }
  assert.equal(forwarded, false);
} finally {
  globalThis.fetch = local;
  server.close();
}
console.log('媒体命令、原生能力、工具状态、视频取回限制与附件拦截通过。');
