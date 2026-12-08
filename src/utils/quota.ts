/**
 * 订阅额度账本 → UI 文案（纯函数，可单测）。
 *
 * 展示原则与云端账本一致：宁虚低不虚高。
 * 非法值/负数一律按 0 处理，绝不让用户看到「3 条可推」但实际推不出去。
 */
export interface QuotaLike {
  quota: number;
  totalSpent: number;
}

export interface QuotaDisplay {
  num: string;
  hint: string;
}

export function describeQuota(q: QuotaLike | null | undefined): QuotaDisplay {
  const quota = q && Number.isFinite(q.quota) && q.quota > 0 ? Math.floor(q.quota) : 0;
  const spent = q && Number.isFinite(q.totalSpent) && q.totalSpent > 0 ? Math.floor(q.totalSpent) : 0;

  if (quota > 0) {
    return {
      num: `${quota} 条可推`,
      hint: `已推送 ${spent} 条 · 打开本页自动续攒`
    };
  }
  return {
    num: '0 条可推',
    hint: '点「开启」或下次打开本页攒额度'
  };
}

/** 进度条满格对应的条数：只是视觉刻度，不是额度上限 */
export const QUOTA_BAR_CAP = 5;

/**
 * 额度进度 0~1（与 describeQuota 同一判据：非法值/负数按 0，宁虚低不虚高）。
 * 超过 cap 时满格。
 */
export function quotaProgress(q: QuotaLike | null | undefined, cap: number = QUOTA_BAR_CAP): number {
  const quota = q && Number.isFinite(q.quota) && q.quota > 0 ? Math.floor(q.quota) : 0;
  const c = Number.isFinite(cap) && cap > 0 ? cap : QUOTA_BAR_CAP;
  return Math.min(1, quota / c);
}