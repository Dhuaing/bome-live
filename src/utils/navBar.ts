import Taro from '@tarojs/taro';
import { normalizeNavBarMetrics, type NavBarMetrics } from './navBarMetrics';

export type { NavBarMetrics } from './navBarMetrics';

let cached: NavBarMetrics | null = null;

/**
 * 读取微信胶囊几何尺寸（只缓存有效读数，异常或早期调用回退安全值）。
 * 配合页面 navigationStyle: 'custom' 实现无缝纯白顶栏。
 */
export function getNavBarMetrics(): NavBarMetrics {
  if (cached) return cached;
  try {
    const rect = Taro.getMenuButtonBoundingClientRect();
    if (rect && rect.top > 0 && rect.height > 0 && rect.bottom > rect.top) {
      cached = normalizeNavBarMetrics(rect);
      return cached;
    }
  } catch (e) {
    // 非微信环境或早期调用：回退安全默认值（不写入 cached，留给后续重试）
  }
  return normalizeNavBarMetrics(null);
}
