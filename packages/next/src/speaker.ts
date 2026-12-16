import type { ISpeaker } from '@mi-gpt/engine/base';
import { sleep } from '@mi-gpt/utils';
import { kDefaultSpeakerCapability } from './model.js';
import { type MiDeviceServices, MiService } from './service.js';
import { playChunkedTts } from './tts-play.js';
import { createTtsStatusProbe, createTtsWaiter, readProbeAnswer } from './tts-status.js';

/** 打断小爱后，探测「它是否已经静音」的间隔与总上限 */
const kSilencePollMs = 250;
const kSilenceTimeoutMs = 1_500;
/** 探针不可用时的固定等待：stop 指令通常 100~200ms 生效，这里留一倍余量 */
const kSilenceFallbackMs = 500;

export interface IPlayMessageOptions {
  text?: string;
  url?: string;
  /**
   * 是否等这段文字念完再返回
   *
   * 引擎默认回复和流式回复都会传 true。开启后长文本会按 45 字分块，
   * 每块之间按估算时长等待，避免下一块压到上一块结尾。
   */
  blocking?: boolean;
  /** 取消信号：触发后停止等待并跳过后续分块 */
  signal?: AbortSignal;
}

/**
 * 单个音箱的 Speaker
 */
class SingleSpeaker implements ISpeaker {
  constructor(private device: MiDeviceServices) {}

  /**
   * 播放文字、音频链接
   *
   * 文字优先走 MiNA 的 TTS；MiNA 不可用或失败时，再按该音箱型号的
   * MIoT「播放文本」指令兜底（LX01 / S12A 是 [5, 1]，其余多为 [5, 3]）
   */
  async play({ text, url, blocking, signal }: IPlayMessageOptions = {}) {
    const { MiNA, MiOT, capability } = this.device;
    if (signal?.aborted) {
      return false;
    }
    if (url) {
      return MiNA ? MiNA.play({ url }) : false;
    }
    if (!text) {
      return false;
    }
    if (blocking) {
      const label = `音箱（${this.device.did}）`;
      return playChunkedTts(text, {
        label,
        signal,
        waitForChunk: createTtsWaiter(this.device, label),
        playChunk: async (chunk) => {
          const ok = MiNA ? await MiNA.play({ text: chunk }) : false;
          if (ok || !MiOT) {
            return ok;
          }
          const [siid, aiid] = capability.ttsCommand;
          return MiOT.doAction(siid, aiid, chunk);
        },
      });
    }
    const ok = MiNA ? await MiNA.play({ text }) : false;
    if (ok || !MiOT) {
      return ok;
    }
    const [siid, aiid] = capability.ttsCommand;
    return MiOT.doAction(siid, aiid, text);
  }

  /**
   * 中断原来小爱的运行
   */
  async abortXiaoAI() {
    const { MiNA } = this.device;
    if (!MiNA) {
      return false;
    }
    const stopped = await MiNA.stop();
    if (!stopped) {
      return false;
    }
    // stop() 只是「下发一条停止指令」，设备缓冲区里还留着没念完的半句。
    // 现场听到的「我要」＋「正在思考中」叠在一起就是它：小爱正念
    // 「看来我还要再学习一下」，我们的提示音直接压了上去。
    await this._waitUntilSilent();
    return true;
  }

  /**
   * 等小爱真的不出声了再返回
   *
   * 有状态探针就每 250ms 问一次，最多等 1.5 秒；探针不可用（设备不支持 /
   * `ttsStatusCheck: false` / 探针预算用光）就固定等 500ms。
   * 只花探针预算，不额外占用轮询额度。
   */
  private async _waitUntilSilent() {
    const probe = createTtsStatusProbe(this.device);
    if (!probe) {
      await sleep(kSilenceFallbackMs);
      return;
    }
    const deadline = Date.now() + kSilenceTimeoutMs;
    while (Date.now() < deadline) {
      const { playing } = readProbeAnswer(await probe.isPlaying());
      if (playing === false) {
        return;
      }
      if (playing === undefined) {
        // 查不到（没预算 / 接口不支持）：按固定值等，别在这里死循环
        await sleep(kSilenceFallbackMs);
        return;
      }
      await sleep(kSilencePollMs);
    }
  }
}

/**
 * 多音箱广播 Speaker：同时操作所有音箱
 */
class BroadcastSpeaker implements ISpeaker {
  constructor(private devices: MiDeviceServices[]) {}

  private static async _broadcast(
    devices: MiDeviceServices[],
    action: (speaker: SingleSpeaker) => Promise<boolean>,
  ) {
    const targets = devices.filter((d) => d.MiNA || d.MiOT);
    if (targets.length === 0) {
      return false;
    }
    const results = await Promise.all(targets.map((d) => action(new SingleSpeaker(d))));
    return results.some(Boolean);
  }

  async play(options: IPlayMessageOptions = {}) {
    return BroadcastSpeaker._broadcast(this.devices, (speaker) => speaker.play(options));
  }

  async abortXiaoAI() {
    return BroadcastSpeaker._broadcast(this.devices, (speaker) => speaker.abortXiaoAI());
  }
}

/**
 * 多音箱管理器
 *
 * - MiGPT 引擎把它当做一个普通的 ISpeaker 使用
 * - 单音箱：行为与旧版完全一致
 * - 多音箱：默认广播（所有音箱同时播放/中断），也可通过 of(did) 路由到指定音箱
 */
class SpeakerManager implements ISpeaker {
  /**
   * 获取指定音箱的 Speaker
   *
   * - did 为空：只有一个音箱时返回该音箱，多个音箱时返回广播 Speaker
   * - did 不存在：返回一个空操作 Speaker（不会误播到其他音箱）
   */
  of(did?: string): ISpeaker {
    if (did) {
      // 用 getDevice 而不是直接比 did：名称 / 备注名 / miotDID / mac 都能命中
      const device = MiService.getDevice(did);
      if (device) {
        return new SingleSpeaker(device);
      }
      console.warn(`⚠️ 未找到音箱（${did}），已忽略本次播放请求`);
      return new SingleSpeaker({ did, capability: kDefaultSpeakerCapability });
    }
    if (MiService.devices.length === 1) {
      return new SingleSpeaker(MiService.devices[0]!);
    }
    return new BroadcastSpeaker(MiService.devices);
  }

  /**
   * 播放文字、音频链接（广播到所有音箱，任一成功即返回 true）
   */
  async play(options: IPlayMessageOptions = {}) {
    return new BroadcastSpeaker(MiService.devices).play(options);
  }

  /**
   * 中断所有音箱上原来小爱的运行
   */
  async abortXiaoAI() {
    return new BroadcastSpeaker(MiService.devices).abortXiaoAI();
  }
}

export const MiSpeaker = new SpeakerManager();
