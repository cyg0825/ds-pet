/**
 * 语音唤醒卡（全局默认，仅桌面模式生效）：叫名字就打开对话并自动发下一句话。
 *
 * 与语音播报卡分开：本卡管的是「听」的一端——常开麦克风、唤醒词、应答台词与两段等待窗口，
 * 以及本地静音检测的阈值。切换与输入都只改本地状态，随「保存」整包写入用户配置。
 * @module dsh-pet/src/client/settings/wake-card
 */
import type { ChangeEvent, FunctionComponent } from 'react';
import type { SettingsRuntime } from './runtime.ts';
import { INPUT_CLASS, makeUiKit, numberInputProps } from './ui.ts';

/** 本卡编辑的全部值。 */
export interface WakeValues {
  /** 总开关：关掉后桌面 Helper 完全不碰麦克风。 */
  readonly enabled: boolean;
  /** 唤醒词：逗号 / 顿号 / 换行分隔的文本，保存时拆成数组。 */
  readonly words: string;
  /** 被叫醒时应一声的台词；空串 = 只弹气泡不出声。 */
  readonly ackText: string;
  /** 唤醒后等用户把问题说完的窗口（毫秒）。 */
  readonly listenTimeoutMs: number;
  /** 一轮回答后继续等追问的窗口（毫秒）；0 = 每次都要重新叫名字。 */
  readonly followUpMs: number;
  /** 本地静音检测的能量阈值（0.001–1）。 */
  readonly threshold: number;
  /** 把每次识别到的文字写进 logs.txt（排障开关）。 */
  readonly debug: boolean;
}

/** 语音唤醒卡的输入。 */
export interface WakeCardProps {
  /** 保存中或配置未就绪时禁用全部控件。 */
  readonly busy: boolean;
  /** 当前值。 */
  readonly values: WakeValues;
  /** 某个字段被改。 */
  readonly onChange: (patch: Partial<WakeValues>) => void;
  /** 内置默认值；读不到时「恢复默认」按钮禁用。 */
  readonly defaults: WakeValues | null;
  /** 恢复默认：外壳先弹确认，确认后填表并立即保存。 */
  readonly onReset: (next: WakeValues) => void;
}

/**
 * 造语音唤醒卡。
 *
 * @param rt - 注入的 react 能力与翻译函数。
 * @returns 卡片组件。
 */
export function makeWakeCard(rt: SettingsRuntime): FunctionComponent<WakeCardProps> {
  const { h, t } = rt;
  const { cardHead, field, resetButton, toggleCell } = makeUiKit({ h, t });

  return function WakeCard(props: WakeCardProps) {
    const { busy, values } = props;

    /** 文本输入：控件值即配置值，统一随「保存」写入。 */
    const textField = (label: string, value: string, placeholder: string, setter: (v: string) => void) =>
      field(
        t(label),
        h('input', {
          type: 'text',
          className: INPUT_CLASS,
          value,
          placeholder,
          disabled: busy,
          onChange: (e: ChangeEvent<HTMLInputElement>) => setter(e.target.value),
        }),
        t(label + 'Hint'),
      );

    /** 数字输入：与其它卡一致，空串是合法中间态，失焦才提交。 */
    const numField = (
      label: string,
      value: number,
      setter: (v: number) => void,
      extra: { step: string; min: string; max?: string },
    ) => field(t(label), h('input', numberInputProps(value, setter, { ...extra, disabled: busy })), t(label + 'Hint'));

    return h('div', {
      className: 'dsh-pet-cfg__card',
      children: [
        cardHead(
          t('wakeTitle'),
          t('wakeHint'),
          resetButton(
            () => {
              if (props.defaults !== null) props.onReset({ ...props.defaults });
            },
            busy || props.defaults === null,
          ),
        ),
        h('div', {
          className: 'dsh-pet-cfg__grid2',
          children: [
            toggleCell('wakeEnabled', values.enabled, busy, (v) => props.onChange({ enabled: v })),
            toggleCell('wakeDebug', values.debug, busy, (v) => props.onChange({ debug: v })),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__grid2',
          children: [
            textField('wakeWordsLabel', values.words, '小鲸鱼, 小金鱼, 小鲸', (v) => props.onChange({ words: v })),
            textField('wakeAckLabel', values.ackText, '我在呢～', (v) => props.onChange({ ackText: v })),
          ],
        }),
        h('div', {
          className: 'dsh-pet-cfg__grid3',
          children: [
            numField('wakeListenTimeoutLabel', values.listenTimeoutMs, (v) => props.onChange({ listenTimeoutMs: v }), {
              step: '100',
              min: '0',
              max: '600000',
            }),
            numField('wakeFollowUpLabel', values.followUpMs, (v) => props.onChange({ followUpMs: v }), {
              step: '100',
              min: '0',
              max: '600000',
            }),
            numField('wakeThresholdLabel', values.threshold, (v) => props.onChange({ threshold: v }), {
              step: '0.001',
              min: '0.001',
              max: '1',
            }),
          ],
        }),
      ],
    });
  };
}
