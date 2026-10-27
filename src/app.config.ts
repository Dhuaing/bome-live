export default defineAppConfig({
  pages: [
    'pages/home/index',
    'pages/subscribe/index',
    'pages/mine/index',
    'pages/streamer-detail/index'
  ],
  window: {
    backgroundTextStyle: 'light',
    navigationBarBackgroundColor: '#FFFFFF',
    navigationBarTitleText: '播了么',
    navigationBarTextStyle: 'black'
  },
  tabBar: {
    color: '#8E8E93',
    selectedColor: '#FE2C55',
    backgroundColor: '#FFFFFF',
    borderStyle: 'white',
    list: [
      {
        pagePath: 'pages/home/index',
        text: '首页',
        iconPath: 'assets/tabbar/home.svg',
        selectedIconPath: 'assets/tabbar/home-selected.svg'
      },
      {
        pagePath: 'pages/subscribe/index',
        text: '订阅',
        iconPath: 'assets/tabbar/subscribe.svg',
        selectedIconPath: 'assets/tabbar/subscribe-selected.svg'
      },
      {
        pagePath: 'pages/mine/index',
        text: '我的',
        iconPath: 'assets/tabbar/mine.svg',
        selectedIconPath: 'assets/tabbar/mine-selected.svg'
      }
    ]
  }
})
