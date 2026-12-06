/**
 * 设置打开桥的契约测试：捕获 opener、无 opener 不消费信号、收到 true 才打开、失败静默。
 *
 * 这些分支决定「右键点设置」是否直达，而不是闪一下主窗口就没了。
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  openPetConfigSection,
  pollSettingsOpenOnce,
  rememberSettingsOpener,
  startSettingsOpenPoll,
} from './open-bridge.ts';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** 用固定响应替换全局 fetch，并记录请求地址。 */
function mockFetch(response: { ok?: boolean; open?: unknown } | Error): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input));
    if (response instanceof Error) throw response;
    return {
      ok: true,
      json: async () => response,
    } as Response;
  }) as typeof fetch;
  return calls;
}

describe('open-bridge —— 打开 pet-config', () => {
  test('捕获 opener 后立即调用 pet-config', () => {
    const seen: Array<string | undefined> = [];
    rememberSettingsOpener((id) => seen.push(id));
    assert.equal(openPetConfigSection(), true);
    assert.deepEqual(seen, ['pet-config']);
  });

  test('没有 opener 时只返回 false，不发请求（信号不被提前消费）', async () => {
    rememberSettingsOpener(undefined);
    const calls = mockFetch({ ok: true, open: true });
    assert.equal(await pollSettingsOpenOnce(), false);
    assert.equal(calls.length, 0);
  });

  test('收到 open:true 才打开，open:false 不动', async () => {
    const seen: Array<string | undefined> = [];
    rememberSettingsOpener((id) => seen.push(id));

    mockFetch({ ok: true, open: true });
    assert.equal(await pollSettingsOpenOnce(), true);
    assert.deepEqual(seen, ['pet-config']);

    mockFetch({ ok: true, open: false });
    assert.equal(await pollSettingsOpenOnce(), false);
    assert.deepEqual(seen, ['pet-config'], 'false 不再调用');
  });

  test('请求失败静默返回 false', async () => {
    rememberSettingsOpener(() => {});
    mockFetch(new Error('host down'));
    assert.equal(await pollSettingsOpenOnce(), false);
  });

  test('停止后不再轮询', async () => {
    rememberSettingsOpener(() => {});
    const calls = mockFetch({ ok: true, open: false });
    const stop = startSettingsOpenPoll(5);
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();
    const atStop = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, atStop, '清理后不应再发请求');
  });

});