/**
 * 「打开桌宠设置」的跨进程信号：桌面 Helper 的右键菜单只需要发一次 POST，
 * DSH 客户端下一次轮询就用捕获到的 `openSettings('pet-config')` 打开设置页。
 *
 * 读即消费：GET 拿到 true 后立刻清回 false，避免客户端重渲染或多窗口重复弹设置。
 * 状态只在进程内存里，不写盘；宿主重启后信号自然消失。
 * @module dsh-pet/src/host/routes/settings-open
 */
import type { PetRouteDeps, RouteInput } from './types.ts';
import type { RouteResult } from '../http.ts';
import { methodNotAllowed, okResult } from './result.ts';

/** 客户端还没来取走的打开请求。 */
let pending = false;

/** 测试与宿主重载时清空信号。 */
export function resetSettingsOpen(): void {
  pending = false;
}

/**
 * 「打开设置」领域：POST 置位，GET 读取并消费。
 *
 * @param _deps - 路由依赖（本领域不读 store）。
 * @param input - 路由输入。
 * @returns 命中时给出应答，否则 undefined 交给下一个处理器。
 */
export async function handleSettingsOpenRoutes(
  _deps: PetRouteDeps,
  input: RouteInput,
): Promise<RouteResult | undefined> {
  if (input.rest !== 'settings/open') return undefined;
  if (input.method === 'POST') {
    pending = true;
    return okResult({ ok: true });
  }
  if (input.method === 'GET') {
    const open = pending;
    pending = false;
    return okResult({ ok: true, open });
  }
  return methodNotAllowed();
}
