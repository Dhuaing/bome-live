import React, { useEffect } from 'react';
import Taro, { useDidShow, useDidHide } from '@tarojs/taro';
import { StreamerProvider } from '@/store/streamer';
// 全局样式
import './app.scss';

function App(props) {
  useEffect(() => {
    // 仅微信小程序初始化云开发
    if (process.env.TARO_ENV === 'weapp') {
      try {
        Taro.cloud.init({ env: 'bome-app-d6gb6gk0j89b15e5e', traceUser: true });
        console.log('[App] cloud init success');
      } catch (e) {
        console.error('[App] cloud init failed:', e);
      }
    }
  }, []);

  useDidShow(() => {});
  useDidHide(() => {});

  return <StreamerProvider>{props.children}</StreamerProvider>;
}

export default App;
