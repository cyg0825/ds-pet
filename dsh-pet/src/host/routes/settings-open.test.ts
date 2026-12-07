/**
 * 「打开设置」信号的契约测试：POST 置位、GET 读即消费、其余方法 405、别的路径不抢答。
 *
 * 消费语义是关键：客户端每秒轮询，若 GET 不清标记会反复打开设置页。
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { handleSettingsOpenRoutes, resetSettingsOpen } from './settings-open.ts';
import type { RouteInput } from './types.ts';

/** 只填本领域会读的字段；依赖表本领域不读，传空对象。 */
function input(rest: string, method: string): RouteInput {
  return { url: new URL('http://127.0.0.1/dsh-pet-7340/' + rest), rest, method };
}

/** RouteResult 是判别联合；断言 kind 后再读 status/obj，避免可选链把类型抹成宽联合。 */
function json(result: Awaited<ReturnType<typeof handleSettingsOpenRoutes>>) {
  assert.ok(result !== undefined && result.kind === 'json');
  return result;
}

describe('settings/open —— 一次性打开信号', () => {
  beforeEach(() => resetSettingsOpen());

  test('POST 置位，GET 读到 true 后立刻清回 false', async () => {
    const posted = json(await handleSettingsOpenRoutes({} as never, input('settings/open', 'POST')));
    assert.equal(posted.status, 200);
    assert.deepEqual(posted.obj, { ok: true });

    const first = json(await handleSettingsOpenRoutes({} as never, input('settings/open', 'GET')));
    assert.equal(first.status, 200);
    assert.deepEqual(first.obj, { ok: true, open: true });

    const second = json(await handleSettingsOpenRoutes({} as never, input('settings/open', 'GET')));
    assert.equal(second.status, 200);
    assert.deepEqual(second.obj, { ok: true, open: false });
  });

  test('GET 在没人 POST 时返回 false', async () => {
    const result = json(await handleSettingsOpenRoutes({} as never, input('settings/open', 'GET')));
    assert.equal(result.status, 200);
    assert.deepEqual(result.obj, { ok: true, open: false });
  });

  test('其它方法 405，别的路径不接管', async () => {
    const wrong = json(await handleSettingsOpenRoutes({} as never, input('settings/open', 'DELETE')));
    assert.equal(wrong.status, 405);

    const other = await handleSettingsOpenRoutes({} as never, input('settings/other', 'GET'));
    assert.equal(other, undefined);
  });
});
