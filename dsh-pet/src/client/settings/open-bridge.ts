/**
 * 「打开桌宠设置」的客户端桥：桌面 Helper 右键菜单 POST 一个一次性信号，
 * 这里轮询取到后调用注册进来的 opener，直接落在桌宠配置页。
 *
 * opener 由 app.ts 从 `sidebar.settings` 槽的 store 取得（`openSection`）。没有设置外壳时
 * opener 一直是 undefined，轮询也不消费信号，菜单点击退化为只把主窗口叫到前台，不会丢配置或报错。
 * @module dsh-pet/src/client/settings/open-bridge
 */
import { ROUTE_PATH } from '../../shared/constants.ts';

/** 打开设置分区的函数：参数是 section id，缺省打开默认页。 */
type SettingsOpener = (sectionId?: string) => void;

let opener: SettingsOpener | undefined;

/**
 * 记住设置外壳的打开函数；传 undefined 表示设置外壳尚未挂载或已卸载。
 *
 * @param fn - 打开分区的函数（app.ts 从外壳 store 的 `openSection` 构造）。
 */
export function rememberSettingsOpener(fn: SettingsOpener | undefined): void {
  opener = typeof fn === 'function' ? fn : undefined;
}

/**
 * 立即打开桌宠配置页。
 *
 * @returns 捕获到 opener 且已调用时为 true；否则 false（调用方可退化为聚焦主窗口）。
 */
export function openPetConfigSection(): boolean {
  if (opener === undefined) return false;
  opener('pet-config');
  return true;
}

/**
 * 读一次一次性信号；只有打开动作真的发生时才返回 true。
 *
 * 没有 opener 时直接返回，不发请求——否则信号会被「设置外壳还没挂载」提前吃掉。
 * 请求失败一律静默：宿主重启期间下一拍自然重试。
 *
 * @returns 是否调用了 opener 打开 pet-config。
 */
export async function pollSettingsOpenOnce(): Promise<boolean> {
  if (opener === undefined) return false;
  try {
    const response = await fetch(ROUTE_PATH + '/settings/open', { cache: 'no-store' });
    if (!response.ok) return false;
    const body = (await response.json()) as { ok?: unknown; open?: unknown };
    if (body.ok === false || body.open !== true) return false;
    return openPetConfigSection();
  } catch {
    return false;
  }
}

/**
 * 启动轮询，交给 `ctx.effect` 清理。
 *
 * @param intervalMs - 轮询间隔（毫秒），测试可调小。
 * @returns 停止轮询的清理函数。
 */
export function startSettingsOpenPoll(intervalMs = 1500): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    if (!stopped) void pollSettingsOpenOnce();
  }, intervalMs);
  void pollSettingsOpenOnce();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
