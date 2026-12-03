import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { renderPatch, syncDshProvider, listDshProfiles, dshModelEntry, dshProvider, ENTRY_ID, PROVIDER_ID } from '../src/dsh-config.js';

const model = (name, extra = {}) => ({ id: `opencode/${name}`, name, images: false, toolcall: true, ...extra });
const ENDPOINT = 'http://127.0.0.1:41980/v1';
const entryOf = text => parse(text).find(entry => entry.id === ENTRY_ID);

test('空文件补成块状 patch，provider 落在 llm-pi-ai 的 config.providers 下', () => {
  const text = renderPatch('', dshProvider([model('Big Pickle')], ENDPOINT, 'key-1'));
  const entry = entryOf(text);
  assert.equal(entry.name, '@deepseek-ai/dsh-llm-pi-ai');
  const provider = entry.config.providers[PROVIDER_ID];
  assert.equal(provider.api, 'openai-completions');
  assert.equal(provider.baseURL, ENDPOINT);
  // 口令留在我们自己维护的这份配置里，不碰 ~/.dsh/.credentials.yaml。
  assert.equal(provider.headers.Authorization, 'Bearer key-1');
  assert.deepEqual(provider.models.map(m => m.id), ['opencode/Big Pickle']);
});

test('合并进已有 llm-pi-ai 条目，用户的其它 provider 一个不动', () => {
  const source = [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      user-provider:',
    '        displayName: Mine',
    '',
  ].join('\n');
  const text = renderPatch(source, dshProvider([model('Space Bunny')], ENDPOINT, 'k'));
  const providers = Object.keys(entryOf(text).config.providers);
  assert.deepEqual(providers, ['user-provider', PROVIDER_ID]);
  // 只能有一条 llm-pi-ai：追加第二条会把用户的其它 provider 整段顶掉。
  assert.equal(parse(text).filter(entry => entry.id === ENTRY_ID).length, 1);
});

test('摘掉自己只删 oc-ferry，摘空后的容器一起收掉', () => {
  const withOwn = renderPatch('', dshProvider([model('Big Pickle')], ENDPOINT, 'k'));
  const cleaned = renderPatch(withOwn, null);
  assert.deepEqual(parse(cleaned), []);

  const shared = renderPatch([
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      user-provider:',
    '        displayName: Mine',
    '',
  ].join('\n') + '      ' + PROVIDER_ID + ':\n        displayName: OC Ferry\n', null);
  const providers = Object.keys(entryOf(shared).config.providers);
  assert.deepEqual(providers, ['user-provider']);
});

test('不可解析的 YAML 直接报错，不写坏别人的配置', () => {
  assert.throws(() => renderPatch('a: [1,\n', dshProvider([], ENDPOINT, 'k')), /不是可解析的 YAML/);
});

test('模型条目带上下文与输出上限，仅对话模型在名字上标出来', () => {
  const entry = dshModelEntry({ ...model('Mini'), context: 128000, output: 8192, images: true, chatOnly: true });
  assert.deepEqual(entry, {
    id: 'opencode/Mini', name: 'OC · Mini（仅对话）', input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192,
  });
  // 目录没声明就用 dsh 自己的默认，不把 0 当成上限。
  const fallback = dshModelEntry(model('Plain'));
  assert.equal(fallback.contextWindow, 262144);
  assert.equal(fallback.maxTokens, 32768);
});

test('只认有 package.json 的 profile，node_modules 之类被跳过', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-home-'));
  for (const name of ['desktop', 'web', 'node_modules']) {
    await fs.mkdir(path.join(home, 'profiles', name), { recursive: true });
  }
  await fs.writeFile(path.join(home, 'profiles', 'desktop', 'package.json'), '{}');
  await fs.writeFile(path.join(home, 'profiles', 'web', 'package.json'), '{}');
  const profiles = await listDshProfiles(home);
  assert.deepEqual(profiles.map(profile => profile.name), ['desktop', 'web']);
  await fs.rm(home, { recursive: true, force: true });
});

test('写入所有 profile：内容相同不重复写，清空时只摘自己的条目', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sync-'));
  const profiles = [];
  for (const name of ['desktop', 'web']) {
    const directory = path.join(home, 'profiles', name);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'package.json'), '{}');
    profiles.push({ name, patchFile: path.join(directory, 'cordis.patch.yml') });
  }
  const first = await syncDshProvider(profiles, [model('Big Pickle')], ENDPOINT, 'k');
  assert.equal(first.changed, true);
  assert.equal(first.count, 1);
  assert.deepEqual(first.profiles, ['desktop', 'web']);

  const second = await syncDshProvider(profiles, [model('Big Pickle')], ENDPOINT, 'k');
  assert.equal(second.changed, false);

  // 改了模型才算一次真正的写入，并留一份备份。
  const third = await syncDshProvider(profiles, [model('Big Pickle'), model('Space Bunny')], ENDPOINT, 'k');
  assert.equal(third.changed, true);
  assert.equal(third.count, 2);
  const backups = (await fs.readdir(path.join(home, 'profiles', 'desktop'))).filter(name => name.includes('.oc-ferry-'));
  assert.equal(backups.length, 1);

  const cleared = await syncDshProvider(profiles, [], ENDPOINT, 'k', { allowEmpty: true });
  assert.equal(cleared.count, 0);
  const text = await fs.readFile(profiles[0].patchFile, 'utf8');
  assert.equal(parse(text).some(entry => entry.id === ENTRY_ID), false);
  await fs.rm(home, { recursive: true, force: true });
});

test('没有 profile 或空清单又没授权清空时，拒绝动配置', async () => {
  await assert.rejects(() => syncDshProvider([], [model('X')], ENDPOINT, 'k'), /未检测到 DSH profile/);
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-empty-'));
  await fs.mkdir(path.join(home, 'profiles', 'desktop'), { recursive: true });
  await fs.writeFile(path.join(home, 'profiles', 'desktop', 'package.json'), '{}');
  const profiles = [{ name: 'desktop', patchFile: path.join(home, 'profiles', 'desktop', 'cordis.patch.yml') }];
  await assert.rejects(() => syncDshProvider(profiles, [], ENDPOINT, 'k'), /Empty model discovery/);
  await fs.rm(home, { recursive: true, force: true });
});
