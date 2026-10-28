import { useEffect } from 'react';
import type { PropsWithChildren } from 'react';
import Taro from '@tarojs/taro';
import { StreamerProvider } from '@/store/streamer';
import { CLOUD_ENV_ID } from '@/constants/cloud';
// 全局样式
import './app.scss';

function App({ children }: PropsWithChildren) {
  useEffect(() => {
    // 仅微信小程序初始化云开发。H5 端没有 Taro.cloud，不初始化。
    if (process.env.TARO_ENV === 'weapp') {
      try {
        Taro.cloud.init({ env: CLOUD_ENV_ID, traceUser: true });
      } catch (e) {
        console.error('[App] cloud init failed:', e);
      }
    }
  }, []);

  return <StreamerProvider>{children}</StreamerProvider>;
}

export default App;
