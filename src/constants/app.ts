/**
 * 应用版本号：编译期由 config/index.ts 的 defineConstants 从 package.json 注入。
 * 必须整体写 process.env.TARO_APP_VERSION，webpack 只替换声明过的键。
 */
export const APP_VERSION: string = process.env.TARO_APP_VERSION || '';
