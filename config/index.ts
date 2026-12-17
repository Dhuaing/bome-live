import { defineConfig, type UserConfigExport } from '@tarojs/cli';
import TsconfigPathsPlugin from 'tsconfig-paths-webpack-plugin';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import devConfig from './dev';
import prodConfig from './prod';
// https://taro-docs.jd.com/docs/next/config#defineconfig-辅助函数
export default defineConfig<'webpack5'>(async (merge) => {
  // 云环境 ID 必须显式提供（坑 #5）：这里不给默认值。
  // 旧默认值是另一个已弃用环境，忘传 env 时会静默连错库、产物看起来还"构建成功"。
  const envId = process.env.TCB_ENV_ID || '';
  if (!envId) {
    throw new Error(
      '缺少 TCB_ENV_ID：构建前请设置云开发环境 ID（见 .env.example / AGENTS.md 构建 SOP）'
    );
  }
  // 版本号唯一来源是 package.json，编译期注入，发版不用再手改页面文案
  const appVersion: string = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')).version || '';
  const gatewayHost =
    process.env.TCB_GATEWAY_HOST ||
    `${envId}-1488077222.ap-shanghai.app.tcloudbase.com`;

  const baseConfig: UserConfigExport<'webpack5'> = {
    projectName: 'bome-live',
    date: '2026-11-30',
    designWidth: 375,
    deviceRatio: {
      640: 2.34 / 2,
      750: 1,
      375: 2,
      828: 1.81 / 2,
    },
    sourceRoot: 'src',
    // 小程序端 project.config.json 的 miniprogramRoot 指向 dist-weapp/。
    outputRoot: process.env.TARO_OUTPUT_DIR || 'dist-weapp',
    plugins: ['@tarojs/plugin-html'],
    // 云开发环境 ID / 网关域名在编译期注入。
    // 必须在这里显式声明：webpack 只替换列出的键，
    // 未声明的 process.env.X 会原样进入产物，导致浏览器端 process is not defined。
    defineConstants: {
      'process.env.TARO_APP_CLOUD_ENV_ID': JSON.stringify(envId),
      'process.env.TARO_APP_CLOUD_GATEWAY_HOST': JSON.stringify(gatewayHost),
      // 订阅消息模板 ID（见 docs/小程序注册与云开发迁移指引.md 第 7 步）
      // 留空表示未配置：前端据此隐藏「开启提醒」入口，不假装可用
      'process.env.TARO_APP_SUBS_TEMPLATE_ID': JSON.stringify(process.env.SUBS_TEMPLATE_ID || ''),
      'process.env.TARO_APP_VERSION': JSON.stringify(appVersion),
    },
    copy: {
      patterns: [],
      options: {},
    },
    framework: 'react',
    compiler: {
      type: 'webpack5',
      prebundle: {
        enable: false,
      },
    },
    cache: {
      enable: true, // 开启 Webpack 5 持久化缓存，显著加速二次构建
    },
    mini: {
      postcss: {
        pxtransform: {
          enable: true,
          config: {
            selectorBlackList: ['nut-'],
          },
        },
        cssModules: {
          enable: true, // 开启 CSS Modules
          config: {
            namingPattern: 'module', // 仅 *.module.scss 生效
            generateScopedName: '[name]__[local]___[hash:base64:5]',
          },
        },
      },
      webpackChain(chain) {
        chain.resolve.plugin('tsconfig-paths').use(TsconfigPathsPlugin);
        // 把编译期注入的环境变量与版本号纳入缓存键，防止切换 env 或升版时命中旧缓存
        const existingCache = chain.get('cache');
        if (existingCache && typeof existingCache === 'object') {
          chain.cache({
            ...existingCache,
            version: `${appVersion}|${envId}|${gatewayHost}|${process.env.SUBS_TEMPLATE_ID || ''}`,
          });
        }
      },
    },
  };
  if (process.env.NODE_ENV === 'development') {
    // 本地开发构建配置（不混淆压缩）
    return merge({}, baseConfig, devConfig);
  }
  // 生产构建配置（默认开启压缩混淆等）
  return merge({}, baseConfig, prodConfig);
});
