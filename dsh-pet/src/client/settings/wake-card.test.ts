/**
 * 「语音唤醒」卡（src/client/settings/wake-card.ts）的契约测试。
 *
 * 重点钉两件事：恢复默认要回传全部七个字段（字段名与配置名不同，漏一个会静默不生效）；
 * 文本输入直接回传原文，不在卡片里做拆分（拆分在装配根保存时做，避免两次实现）。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { jsx } from 'react/jsx-runtime';

import { makeWakeCard, type WakeCardProps, type WakeValues } from './wake-card.ts';

interface Node {
  tag: string;
  props: Record<string, unknown>;
}

const h = ((tag: unknown, props: Record<string, unknown>) => ({ tag, props })) as unknown as typeof jsx;
const WakeCard = makeWakeCard({ h, t: (key: string) => key } as never);

function flatten(node: unknown): Node[] {
  if (node === null || node === undefined || typeof node === 'string') return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  const element = node as Node;
  return [element, ...flatten(element.props?.children)];
}

/** 标题行右侧动作组里的按钮。 */
function resetButton(tree: unknown): Node {
  const acts = flatten(tree).find((node) => node.props?.className === 'dsh-pet-cfg__cardActs');
  assert.ok(acts, '标题行应有右侧动作组');
  const button = flatten(acts).find((node) => node.tag === 'button');
  assert.ok(button, '动作组里应有一个按钮');
  return button;
}

const DEFAULTS: WakeValues = {
  enabled: true,
  words: '小鲸鱼, 小金鱼, 小鲸',
  ackText: '我在呢～',
  listenTimeoutMs: 9000,
  followUpMs: 12000,
  threshold: 0.012,
  debug: false,
};

/** 一张卡的完整输入；未覆盖的字段给固定值。 */
function props(over: Partial<WakeCardProps> = {}): WakeCardProps {
  return {
    busy: false,
    values: DEFAULTS,
    onChange: () => {},
    defaults: DEFAULTS,
    onReset: () => {},
    ...over,
  };
}

describe('WakeCard —— 恢复默认', () => {
  test('点击回传七项默认值', () => {
    const seen: unknown[] = [];
    const tree = WakeCard(props({ onReset: (next: unknown) => seen.push(next) }));
    (resetButton(tree).props.onClick as () => void)();
    assert.deepEqual(seen, [DEFAULTS]);
  });

  test('没有默认值时禁用', () => {
    const tree = WakeCard(props({ defaults: null }));
    assert.equal(resetButton(tree).props.disabled, true);
  });
});

describe('WakeCard —— 输入', () => {
  test('唤醒词输入回传原文', () => {
    const seen: unknown[] = [];
    const tree = WakeCard(props({ onChange: (patch: unknown) => seen.push(patch) }));
    const input = flatten(tree).find(
      (node) => node.tag === 'input' && node.props?.placeholder === '小鲸鱼, 小金鱼, 小鲸',
    );
    assert.ok(input, '应有唤醒词输入框');
    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '小鲸鱼，小金鱼' } });
    assert.deepEqual(seen, [{ words: '小鲸鱼，小金鱼' }]);
  });
});
