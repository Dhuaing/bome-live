import Taro from '@tarojs/taro';
import { SUBS_TEMPLATE_ID } from '@/constants/notify';

export type NotifyPermissionResult = 'accepted' | 'rejected' | 'unavailable';

// Taro 4.1.9 的类型定义错并了签名（要求 entityIds），微信真实 API 只有 tmplIds。
// 见 https://developers.weixin.qq.com/miniprogram/dev/api/open-api/subscription-message/wx.requestSubscribeMessage.html
type SubscribeOptions = { tmplIds: string[] };
type SubscribeResult = Record<string, string | undefined> & { errMsg?: string };
const requestSubscribeMessage = Taro.requestSubscribeMessage as unknown as (
  options: SubscribeOptions
) => Promise<SubscribeResult>;

/**
 * 开播提醒的订阅入口（一次性订阅消息）。
 *
 * 额度模型：用户每点一次「允许」给该模板攒一条推送额度，
 * 云函数 watchLive 在主播开播时消费一条发通知。
 * 所以这次调用只是「攒额度」，批量推送靠云端触发器逐分钟巡检。
 *
 * 三种结果都给用户明确反馈，不假装成功：
 * - accepted：用户同意，攒了一条额度
 * - rejected：用户拒绝总开关或该次弹窗（可再次点击开启）
 * - unavailable：H5 端或模板 ID 未配置，链路本身不可用
 */
export async function requestLiveNotifyPermission(): Promise<NotifyPermissionResult> {
  // H5 端没有微信订阅消息能力
  if (process.env.TARO_ENV !== 'weapp') {
    Taro.showToast({ title: '开播提醒请使用微信小程序打开', icon: 'none' });
    return 'unavailable';
  }

  // 模板还没配置（touristappid 阶段走不到这一步，这里兜底防止误报错）
  if (!SUBS_TEMPLATE_ID) {
    Taro.showToast({ title: '提醒模板尚未配置，暂不可开启', icon: 'none' });
    return 'unavailable';
  }

  try {
    const res = await requestSubscribeMessage({ tmplIds: [SUBS_TEMPLATE_ID] });
    const accepted =
      res[SUBS_TEMPLATE_ID] === 'accept' && (res.errMsg || 'ok').includes('ok');
    if (accepted) {
      Taro.showToast({ title: '已开启开播提醒', icon: 'success' });
      return 'accepted';
    }
    Taro.showToast({ title: '未开启，可再次点击', icon: 'none' });
    return 'rejected';
  } catch (e: any) {
    console.error('[subscribeNotify] requestSubscribeMessage failed:', e);
    Taro.showToast({ title: e?.errMsg || '订阅失败，请重试', icon: 'none' });
    return 'rejected';
  }
}
