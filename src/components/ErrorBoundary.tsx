import React from 'react';
import { View, Text } from '@tarojs/components';
import Taro from '@tarojs/taro';
import { reportClientError } from '@/services/reportError';
import styles from './ErrorBoundary.module.scss';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  /** 已重试次数：确定性渲染错误重挂会立刻复崩，必须有上限 */
  retryCount: number;
}

/** 最多重试 2 次，之后只保留「回首页」出口 */
const MAX_RETRIES = 2;

/**
 * 全局渲染容灾：任何页面组件抛错时兜住渲染树，不再整页白屏。
 *
 * 小程序页面没有内建 “crash → 提示重试” 的兜底：一个组件 render 抛错
 * 直接白死整页。这里提供：
 *   - 崩溃后展示可理解的错误态替代白屏
 *   - 「重试」按钮清掉错误态重挂 children（常规瞬时错误即可自愈）
 *   - componentDidCatch 记录错误（AI 值守排障时可见，与坑 #3 呼应：
 *     除 console 外仍不赌日志，可观测层后续可接上报）
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, retryCount: 0 };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo) {
    console.error('[ErrorBoundary] 渲染崩溃已兜底:', error, info.componentStack);
    // 渲染崩溃是最严重的一类（整页不可用），必须上报——否则线上白屏是黑盒
    reportClientError('render', error);
  }

  /**
   * 重试：清错误态重挂 children。
   * 确定性渲染错误会立刻再次崩溃，所以记录次数并在上限后收起重试按钮。
   */
  handleRetry = () => {
    if (this.state.retryCount >= MAX_RETRIES) return;
    this.setState((s) => ({ hasError: false, retryCount: s.retryCount + 1 }));
  };

  /** 回首页同时重置重试计数，给页面一次全新机会 */
  handleBackHome = () => {
    this.setState({ hasError: false, retryCount: 0 });
    Taro.switchTab({ url: '/pages/home/index' });
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    const exhausted = this.state.retryCount >= MAX_RETRIES;
    return (
      <View className={styles.page}>
        <View className={styles.card}>
          <Text className={styles.icon}>🛠️</Text>
          <Text className={styles.title}>页面出了点小问题</Text>
          <Text className={styles.desc}>
            {exhausted
              ? '多次重试仍未恢复，先回首页再试'
              : `数据不会丢，点下面再试一次（已重试 ${this.state.retryCount}/${MAX_RETRIES}）`}
          </Text>
          <View className={styles.actions}>
            {!exhausted && (
              <View className={styles.primaryBtn} hoverStayTime={80} onClick={this.handleRetry}>
                重试
              </View>
            )}
            <View className={styles.secondaryBtn} hoverStayTime={80} onClick={this.handleBackHome}>
              回首页
            </View>
          </View>
        </View>
      </View>
    );
  }
}
