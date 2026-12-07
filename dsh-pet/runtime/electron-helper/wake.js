/**
 * dsh-pet 语音唤醒：常开麦克风 → 本地静音检测切句 → 宿主 /voice/hear（SenseVoice）→ 关键词。
 *
 * 设计口径：
 *   - 只做「听」和「把听清的话交给对话」，不复制宿主的语音识别与对话实现：
 *     音频按宿主约定的 16kHz / 单声道 / PCM16 WAV 上传，回复仍走 /state 的气泡与语音。
 *   - 唤醒词命中后：气泡应一声 + 打开对话弹窗；紧接着说的那句自动填进输入框并发送
 *     （一句话里带问题也能直接发，例如「小女仆，现在几点」）。
 *   - 宠物自己播报语音时压住麦克风，避免把「人家是蓝毛小女仆～」听成新一次唤醒。
 *   - 配置来自宿主 /config 的成品 main 条目（settings 页「语音唤醒」卡写入）：
 *     wakeEnabled / wakeWords / wakeAckText / wakeListenTimeoutMs / wakeFollowUpMs /
 *     wakeThreshold / wakeDebug。拉不到就用本文件里的默认值；wakeEnabled=false 时完全不启动。
 *
 * 注入方式：runtime/electron-helper/index.html 在 renderer.js 之后加载本脚本。
 * 只依赖全局 BASE / sprites / PetShared，不改 shared-core.js 与 sprite.js。
 * @module dsh-pet/runtime/electron-helper/wake
 */
(function () {
  'use strict';

  /** 默认配置：宿主配置缺字段时的兜底，与 assets/config.jsonc 的默认值保持一致。 */
  const DEFAULTS = Object.freeze({
    enabled: false,
    wakeWords: ['小鲸鱼', '小金鱼', '小鲸'],
    ackText: '我在呢～',
    listenTimeoutMs: 9000,
    // 一轮对话结束后继续等用户追问的时长（毫秒）；0 = 每次都要重新叫名字
    followUpMs: 12000,
    silenceMs: 650,
    minSpeechMs: 300,
    maxSegmentMs: 12000,
    threshold: 0.012,
    autoSend: true,
    speakAck: true,
    // 唤醒词必须出现在这句话开头附近，且问题不能是一整段话：环境音里偶然提到名字不该唤醒
    maxWakeIndex: 12,
    maxQuestionChars: 80,
    debug: false,
  });

  let cfg = Object.assign({}, DEFAULTS);
  /** 当前生效的唤醒词：每次判词现取，配置轮询更新后不用重建监听。 */
  function wakeWords() {
    return Array.isArray(cfg.wakeWords)
      ? cfg.wakeWords.filter((word) => typeof word === 'string' && word.trim())
      : DEFAULTS.wakeWords;
  }

  /** 运行状态：全部集中在这里，方便从控制台看（window.__dshPetWake）。 */
  const state = {
    started: false,
    awaiting: false,
    openedByWake: false,
    busy: false,
    suppressedUntil: 0,
    permissionFailed: false,
    lastTranscript: '',
    spokenText: '',
    spokenUntil: 0,
  };

  /** 录音与切句状态（按块推进，16kHz 下 1024 样本 ≈ 64ms）。 */
  let audioCtx = null;
  let mediaStream = null;
  let processor = null;
  let sampleRate = 16000;
  let noiseFloor = 0.005;
  let preRoll = [];
  let segChunks = [];
  let segFrames = 0;
  let inSpeech = false;
  let silenceFrames = 0;
  let awaitTimer = 0;

  /** 日志：渲染端 console 不会进宿主日志，桌面模式下经 petBridge 落到 logs.txt。 */
  function log(message) {
    if (window.petBridge && typeof window.petBridge.wakeLog === 'function') {
      window.petBridge.wakeLog(String(message));
    } else if (cfg.debug) {
      console.log('[dsh-pet wake] ' + message);
    }
  }

  /** 归一化：去掉空白与标点，避免「小女仆，」这种识别结果漏匹配。 */
  function normalize(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[\s，。！？、,.!?;；:：'"“”‘’()（）\-—_…~～·]/g, '');
  }

  /** 找唤醒词；返回命中的原始词与归一化后的文本。 */
  function matchWake(text) {
    const normalized = normalize(text);
    if (!normalized) return null;
    for (const word of wakeWords()) {
      const key = normalize(word);
      if (key && normalized.indexOf(key) !== -1) return { word, key };
    }
    return null;
  }

  /** 去掉唤醒词：优先按原词直接删；识别结果与配置写法有出入时退回归一化文本。 */
  function stripWake(text, hit) {
    const direct = String(text || '')
      .split(hit.word)
      .join('');
    if (direct !== text) return direct;
    const normalized = normalize(text);
    const index = normalized.indexOf(hit.key);
    if (index === -1) return text;
    return normalized.slice(0, index) + normalized.slice(index + hit.key.length);
  }

  /** 清掉首尾标点与多余空白，别把「，」当成问题发出去。 */
  function clean(text) {
    return String(text || '')
      .replace(/^[\s，。！？、,.!?;；:：'"“”‘’()（）\-—_…~～·]+/, '')
      .replace(/[\s，。！？、,.!?;；:：'"“”‘’()（）\-—_…~～·]+$/, '')
      .trim();
  }

  /** 收尾话：听到这些就不再等追问，直接结束本轮语音对话。 */
  function isEndPhrase(text) {
    return /^(再见|拜拜|不聊了|没事了|先这样|退下|闭嘴|结束|不用了)/.test(clean(text));
  }

  /** 系统兜底语音念过的句子：识别结果与它高度重合时当作自己的回声，不送进对话。 */
  function isEcho(text) {
    if (performance.now() > state.spokenUntil || !state.spokenText) return false;
    const normalized = normalize(text);
    if (!normalized) return false;
    return (
      normalized === state.spokenText || normalized.includes(state.spokenText) || state.spokenText.includes(normalized)
    );
  }

  /** 每个采集块的峰值与 RMS：静音判定只认峰值，噪声基线认 RMS 就够了。 */
  function blockStats(block) {
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < block.length; i++) {
      const value = block[i];
      const abs = value < 0 ? -value : value;
      if (abs > peak) peak = abs;
      sum += value * value;
    }
    return { peak, rms: Math.sqrt(sum / (block.length || 1)) };
  }

  /** 把多块 Float32 拼成一整段。 */
  function concatChunks(chunks) {
    let total = 0;
    for (const chunk of chunks) total += chunk.length;
    const out = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  /** 线性重采样到 16kHz（AudioContext 实际采样率不一定是 16k；宿主只收 16k）。 */
  function resampleTo16k(input, from) {
    if (from === 16000) return input;
    const ratio = 16000 / from;
    const length = Math.max(1, Math.round(input.length * ratio));
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const position = i / ratio;
      const left = Math.floor(position);
      const right = Math.min(left + 1, input.length - 1);
      const fraction = position - left;
      out[i] = input[left] * (1 - fraction) + input[right] * fraction;
    }
    return out;
  }

  /** Float32 [-1,1] → PCM16。 */
  function toPcm16(samples) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const value = samples[i] < -1 ? -1 : samples[i] > 1 ? 1 : samples[i];
      out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
    }
    return out;
  }

  /** 拼裸 PCM 的 WAV（44 字节头）；与宿主 provider 校验的格式逐字段对齐。 */
  function encodeWav(pcm, rate) {
    const dataBytes = pcm.length * 2;
    const bytes = new Uint8Array(44 + dataBytes);
    const view = new DataView(bytes.buffer);
    const ascii = (offset, text) => {
      for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
    };
    ascii(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, 'data');
    view.setUint32(40, dataBytes, true);
    for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i], true);
    return bytes;
  }

  /** 字节 → 规范 base64（分段拼，避免长音频撑爆参数栈）。 */
  function toBase64(bytes) {
    let binary = '';
    const chunk = 8192;
    for (let offset = 0; offset < bytes.length; offset += chunk) {
      const end = Math.min(offset + chunk, bytes.length);
      for (let i = offset; i < end; i++) binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  /** 宠物正在播报（含合成等待）时压住麦克风：否则自己的语音会被当成新输入。 */
  function suppressed(now) {
    // 自播语音（含系统 say 兜底）的窗口也算：它不经过 utterance 事件，靠 markSpoken 记时长
    return now < state.suppressedUntil || now < state.spokenUntil;
  }

  /** 丢掉当前半句，回到等下一句的状态。 */
  function resetSegment() {
    inSpeech = false;
    silenceFrames = 0;
    segChunks = [];
    segFrames = 0;
  }

  /** 一句说完：转写并交给 handleTranscript。同一时刻只跑一个识别请求。 */
  async function transcribeSegment(chunks, rate) {
    if (state.busy || suppressed(performance.now())) return;
    const all = concatChunks(chunks);
    if (all.length === 0) return;
    const resampled = resampleTo16k(all, rate);
    const pcm = toPcm16(resampled);
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) {
      const abs = pcm[i] < 0 ? -pcm[i] : pcm[i];
      if (abs > peak) peak = abs;
    }
    if (peak / 0x8000 < 0.002) return; // 整段接近静音：不白送一次识别
    state.busy = true;
    try {
      const response = await fetch(BASE + '/voice/hear', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ audio: toBase64(encodeWav(pcm, 16000)) }),
        signal: AbortSignal.timeout(30000),
      });
      const body = await response.json().catch(() => null);
      if (!body || body.ok !== true) {
        throw new Error((body && (body.message || body.reason)) || '识别失败');
      }
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) return;
      state.lastTranscript = text;
      if (cfg.debug) log('hear: ' + text);
      handleTranscript(text);
    } catch (error) {
      log('hear failed: ' + (error && error.message ? error.message : String(error)));
    } finally {
      state.busy = false;
    }
  }

  /** 采集回调：按块做静音检测，说完一句就交给识别。 */
  function onAudio(event) {
    const block = new Float32Array(event.inputBuffer.getChannelData(0));
    const now = performance.now();
    if (suppressed(now)) {
      resetSegment();
      return;
    }
    const stats = blockStats(block);
    const threshold = Math.max(cfg.threshold, noiseFloor * 3);
    if (!inSpeech) {
      // 噪声基线只在不说话时更新；有声段不能把基线顶高，否则后面会越听越聋
      noiseFloor = Math.min(0.2, noiseFloor * 0.995 + stats.peak * 0.005);
      if (stats.peak > threshold) {
        inSpeech = true;
        silenceFrames = 0;
        segChunks = preRoll.concat([block]);
        segFrames = segChunks.reduce((sum, chunk) => sum + chunk.length, 0);
        preRoll = [];
        if (state.awaiting) armAwaitTimer(cfg.maxSegmentMs + 3000);
      } else {
        preRoll.push(block);
        if (preRoll.length > 3) preRoll.shift();
      }
      return;
    }

    segChunks.push(block);
    segFrames += block.length;
    if (stats.peak <= Math.max(cfg.threshold * 0.7, noiseFloor * 2)) silenceFrames += 1;
    else silenceFrames = 0;

    const silenceMs = (silenceFrames * block.length * 1000) / sampleRate;
    const speechMs = ((segFrames - silenceFrames * block.length) * 1000) / sampleRate;
    const segmentMs = (segFrames * 1000) / sampleRate;
    if (speechMs >= cfg.maxSegmentMs) {
      const chunks = segChunks;
      resetSegment();
      void transcribeSegment(chunks, sampleRate);
      return;
    }
    if (silenceMs >= cfg.silenceMs && speechMs >= cfg.minSpeechMs) {
      const chunks = segChunks;
      resetSegment();
      void transcribeSegment(chunks, sampleRate);
      return;
    }
    // 一直有底噪、迟迟不静音：别把缓冲无限撑大
    if (segmentMs > cfg.maxSegmentMs + 2000) resetSegment();
  }

  /** 当前桌宠实例；还没建好时给 undefined。 */
  function currentSprite() {
    return typeof sprites !== 'undefined' && sprites.length > 0 ? sprites[0] : undefined;
  }

  /** 打开对话弹窗；已经开着就复用。返回弹窗挂载句柄。 */
  function openChat() {
    const sprite = currentSprite();
    if (!sprite || typeof sprite.showChatFromMenu !== 'function') return null;
    if (!sprite.chatMount) sprite.showChatFromMenu();
    return sprite.chatMount || null;
  }

  /** 收起「唤醒时自动打开且没打字」的对话弹窗，别让空框赖在屏幕上。 */
  function closeChatIfEmpty() {
    const sprite = currentSprite();
    if (!sprite || !sprite.chatMount || !state.openedByWake) return;
    const input = sprite.chatMount.el && sprite.chatMount.el.querySelector('textarea');
    if (!input || input.value.trim() === '') sprite.chatMount.close();
  }

  /** 应一声 + 开弹窗，等用户把问题说完。 */
  function acknowledge() {
    const sprite = currentSprite();
    if (!sprite) return;
    try {
      sprite.showWhisper(cfg.ackText, undefined, undefined, 5000, false);
      // 总开关打开时应一声也念出来；手动播报不经过 auto 通道，不会触发回声压制
      if (cfg.speakAck && config && config.voiceEnabled === true && typeof PetShared.speakNotice === 'function') {
        PetShared.speakNotice(cfg.ackText);
      }
    } catch (error) {
      log('ack bubble failed: ' + (error && error.message ? error.message : String(error)));
    }
    const wasOpen = Boolean(sprite.chatMount);
    openChat();
    state.openedByWake = !wasOpen;
  }

  /** 在睡的宠物先叫醒再开聊：睡着时宿主会拒绝对话请求，直接发只会得到一句拒绝台词。 */
  async function ensureAwake(sprite) {
    if (!sprite || !sprite.sleeping) return;
    try {
      sprite.postSleepAction('wake');
    } catch (error) {
      log('wake request failed: ' + (error && error.message ? error.message : String(error)));
      return;
    }
    const deadline = performance.now() + 2500;
    while (performance.now() < deadline && sprite.sleeping) {
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
  }

  /** 把识别结果写进对话输入框并回车发送；弹窗不在就退回直接打 /chat。 */
  function sendQuestion(text) {
    const payload = clean(text);
    if (!payload) return;
    log('send: ' + payload);
    const mount = openChat();
    if (mount && mount.el) {
      const input = mount.el.querySelector('textarea');
      if (input) {
        input.value = payload;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          }),
        );
        return;
      }
    }
    const sprite = currentSprite();
    if (!sprite || !sprite.pet) return;
    fetch(BASE + '/chat?pet=' + encodeURIComponent(sprite.pet.id) + '&surface=desktop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: payload }),
    }).catch((error) => log('chat failed: ' + (error && error.message ? error.message : String(error))));
  }

  /** 等用户开口的计时器：超时就把「唤醒时自动打开的」空弹窗收起来，不打扰。 */
  function armAwaitTimer(ms) {
    window.clearTimeout(awaitTimer);
    awaitTimer = window.setTimeout(() => {
      if (!state.awaiting) return;
      state.awaiting = false;
      state.followUp = false;
      log('listen timeout');
      const sprite = currentSprite();
      if (!sprite || !sprite.chatMount) return;
      if (!state.openedByWake) return;
      const input = sprite.chatMount.el && sprite.chatMount.el.querySelector('textarea');
      if (!input || input.value.trim() === '') sprite.chatMount.close();
    }, ms);
  }

  /** 唤醒后的完整动作：睡着先叫醒，再应一声，最后把问题发出去或等用户补充。 */
  async function respondToWake(question) {
    state.followUp = false;
    const sprite = currentSprite();
    await ensureAwake(sprite);
    acknowledge();
    if (question) {
      sendQuestion(question);
      if (cfg.followUpMs > 0) {
        state.awaiting = true;
        state.followUp = true;
        armAwaitTimer(cfg.followUpMs);
      }
      return;
    }
    state.awaiting = true;
    state.openedByWake = true;
    armAwaitTimer(cfg.listenTimeoutMs);
  }

  /** 一句识别结果的归口：等回答时当问题发出去；否则只认唤醒词。 */
  function handleTranscript(text) {
    const raw = String(text || '').trim();
    if (!raw) return;
    if (isEcho(raw)) {
      log('ignore echo: ' + raw.slice(0, 30));
      return;
    }
    const hit = matchWake(raw);
    if (state.awaiting) {
      const question = clean(hit ? stripWake(raw, hit) : raw);
      if (isEndPhrase(question)) {
        state.awaiting = false;
        state.followUp = false;
        window.clearTimeout(awaitTimer);
        log('end conversation: ' + question);
        closeChatIfEmpty();
        return;
      }
      if (question.length > cfg.maxQuestionChars) {
        log('skip long segment (' + question.length + ' chars)');
        armAwaitTimer(state.followUp ? cfg.followUpMs : cfg.listenTimeoutMs);
        return;
      }
      // 太短的「嗯」「啊」不像问题：留着继续听，不打扰模型
      if (question.length < 2) {
        armAwaitTimer(state.followUp ? cfg.followUpMs : cfg.listenTimeoutMs);
        return;
      }
      sendQuestion(question);
      // 一轮之后继续等追问：Siri 那样叫一次名字可以连着说几句
      if (cfg.followUpMs > 0) {
        state.awaiting = true;
        state.followUp = true;
        armAwaitTimer(cfg.followUpMs);
      } else {
        state.awaiting = false;
      }
      return;
    }
    if (!hit) return;
    const normalized = normalize(raw);
    const index = normalized.indexOf(hit.key);
    if (index > cfg.maxWakeIndex) {
      // 环境音/视频里偶然提到名字：位置太靠后，不当唤醒
      if (cfg.debug) log('ignore late wake word at ' + index + ': ' + raw.slice(0, 40));
      return;
    }
    const question = clean(stripWake(raw, hit));
    log('wake: ' + hit.word + (question ? ' / ' + question : ''));
    void respondToWake(question.length >= 2 && question.length <= cfg.maxQuestionChars ? question : '');
  }

  /** 开麦：只在桌面 helper 里跑；浏览器端有自己的语音输入插件，不走这里。 */
  async function startListening() {
    if (state.started || cfg.enabled !== true) return;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      log('no getUserMedia in this window');
      return;
    }
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      state.permissionFailed = true;
      log('microphone unavailable: ' + (error && error.message ? error.message : String(error)));
      return;
    }
    try {
      audioCtx = new AudioContext({ sampleRate: 16000 });
      await audioCtx.resume();
      sampleRate = audioCtx.sampleRate;
      const source = audioCtx.createMediaStreamSource(mediaStream);
      processor = audioCtx.createScriptProcessor(1024, 1, 1);
      processor.onaudioprocess = onAudio;
      source.connect(processor);
      // 必须接到 destination 才会稳定回调；processor 输出是静音，不会回授
      processor.connect(audioCtx.destination);
      state.started = true;
      log('listening started rate=' + sampleRate + ' words=' + wakeWords().join('/'));
      // 顺带报一下本地兜底语音是否可用：Edge TTS 偶尔 429，兜底能不能出声决定「每句话都有语音」是否成立
      try {
        const voices = window.speechSynthesis ? window.speechSynthesis.getVoices() : [];
        log('system voice ' + (window.speechSynthesis ? 'available, voices=' + voices.length : 'unavailable'));
      } catch (error) {
        log('system voice check failed: ' + (error && error.message ? error.message : String(error)));
      }
    } catch (error) {
      log('audio pipeline failed: ' + (error && error.message ? error.message : String(error)));
      stopListening();
    }
  }

  /** 释放麦克风与音频图（配置关掉或页面卸载时用）。 */
  function stopListening() {
    state.started = false;
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        /* 已断开 */
      }
      processor = null;
    }
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) track.stop();
      mediaStream = null;
    }
    if (audioCtx) {
      void audioCtx.close();
      audioCtx = null;
    }
    resetSegment();
  }

  /** 宠物自己的播报：开始即压住麦克风，结束再放 400ms 尾巴。 */
  if (typeof PetShared !== 'undefined' && typeof PetShared.subscribeVoiceUtterance === 'function') {
    PetShared.subscribeVoiceUtterance((event) => {
      if (!event) return;
      if (event.kind === 'start') state.suppressedUntil = performance.now() + 15000;
      else if (event.kind === 'end') state.suppressedUntil = performance.now() + 400;
    });
  }

  /** 调试出口：控制台能看状态，也能手动喂一句（排障不用真说话）。 */
  window.__dshPetWake = {
    state,
    config: cfg,
    feed(text) {
      handleTranscript(String(text || ''));
    },
    start() {
      void startListening();
    },
    stop: stopListening,
    /** 本地系统语音兜底播放时压住麦克风，避免自己的声音被二次识别。 */
    /** 系统兜底语音开念：把文本与预计结束时间告诉唤醒端，避免把自己的声音当成问题。 */
    markSpoken(text) {
      const normalized = normalize(text);
      if (!normalized) return;
      state.spokenText = normalized;
      state.spokenUntil = performance.now() + Math.min(60000, 3000 + normalized.length * 280);
    },
    pauseFor(ms) {
      const duration = Number(ms);
      state.suppressedUntil = performance.now() + (Number.isFinite(duration) && duration > 0 ? duration : 0);
    },
  };

  /** 从宿主成品配置读唤醒设置：settings 页「语音唤醒」卡的字段名与这里一一对应。 */
  let configLoaded = false;
  let configWarned = false;
  async function refreshConfig() {
    try {
      const response = await fetch(BASE + '/config', { cache: 'no-store' });
      const body = await response.json();
      const main = body && body.main;
      if (!main || typeof main !== 'object') throw new Error('config.main missing');
      cfg.enabled = main.wakeEnabled === true;
      if (Array.isArray(main.wakeWords)) cfg.wakeWords = main.wakeWords;
      if (typeof main.wakeAckText === 'string') cfg.ackText = main.wakeAckText;
      if (main.wakeListenTimeoutMs !== undefined && Number.isFinite(Number(main.wakeListenTimeoutMs))) {
        cfg.listenTimeoutMs = Math.max(1000, Number(main.wakeListenTimeoutMs));
      }
      if (main.wakeFollowUpMs !== undefined && Number.isFinite(Number(main.wakeFollowUpMs))) {
        cfg.followUpMs = Math.max(0, Number(main.wakeFollowUpMs));
      }
      if (main.wakeThreshold !== undefined && Number.isFinite(Number(main.wakeThreshold))) {
        cfg.threshold = Math.min(1, Math.max(0.001, Number(main.wakeThreshold)));
      }
      cfg.debug = main.wakeDebug === true;
      configLoaded = true;
      if (cfg.enabled && !state.started) void startListening();
      else if (!cfg.enabled && state.started) stopListening();
    } catch (error) {
      if (!configWarned) {
        configWarned = true;
        log('config load failed: ' + (error && error.message ? error.message : String(error)));
      }
    }
  }

  // 窗口建好略等一拍再读配置：启动瞬间配置/音频设备都没就绪，抢开会撞上 NotFound。
  window.setTimeout(async () => {
    await refreshConfig();
    if (!configLoaded) {
      // 宿主没起来/配置读不到：稍后重试，不拿默认值硬开麦
      window.setTimeout(() => void refreshConfig(), 5000);
      return;
    }
    if (cfg.enabled) void startListening();
  }, 1500);
  // 设置页保存后配置立即变化：低频轮询让「开关」不用重载 Helper 也能生效
  window.setInterval(() => void refreshConfig(), 15000);
})();
