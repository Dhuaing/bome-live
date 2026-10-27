// 获取主播列表云函数
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

// 兼容 HTTP 网关调用（参数在 event.body / queryStringParameters）
function parseParams(event) {
  if (!event || typeof event !== 'object') return {}
  if (event.platform || event.category) return event
  const merged = Object.assign({}, event.queryStringParameters)
  if (event.body) {
    try {
      const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body
      Object.assign(merged, body)
    } catch (e) {}
  }
  return merged
}

exports.main = async (event, context) => {
  try {
    const { platform, category } = parseParams(event)

    let query = db.collection('streamers')
    let where = {}
    if (platform) where.platform = platform
    if (category) where.category = category

    // 优先从数据库读取，没有则使用内置数据
    let streamers = []
    try {
      const res = await query.where(where).get()
      streamers = res.data
    } catch (e) {
      console.log('[getStreamerList] 数据库为空，使用内置数据')
    }

    // 如果数据库为空，返回内置主播列表
    if (streamers.length === 0) {
      streamers = getBuiltinStreamers()
      // 尝试写入数据库
      try {
        const batch = streamers.map((s) => db.collection('streamers').add({ data: s }))
        await Promise.all(batch)
      } catch (e) {
        console.error('[getStreamerList] 写入数据库失败:', e.message)
      }
    }

    return { code: 0, message: 'success', data: streamers }
  } catch (err) {
    console.error('[getStreamerList] error:', err)
    return { code: -1, message: err.message || '获取主播列表失败', data: [] }
  }
}

function getBuiltinStreamers() {
  const now = Date.now()
  return [
    {
      id: '1',
      name: '冻腰（三角洲行动）',
      avatar: 'https://p3.douyinpic.com/aweme/100x100/aweme-avatar/tos-cn-avt-0015_c07a78cb7261674baf2f2b110c4bdd1e.jpeg?from=3067671334',
      platform: 'douyin',
      category: '游戏',
      description: '三角洲行动游戏主播，实时开播状态已接入',
      douyinRoomId: '7684910568863959858',
      uniqueId: '54681081079',
      roomUrl: 'https://live.douyin.com/54681081079',
      followers: 0,
      createTime: now
    },
    {
      id: '2',
      name: '疯狂小杨哥',
      avatar: 'https://picsum.photos/id/177/200/200',
      platform: 'douyin',
      category: '带货',
      description: '搞笑带货主播，直播间欢乐多',
      douyinRoomId: '',
      followers: 12000000,
      createTime: now
    },
    {
      id: '3',
      name: '董宇辉',
      avatar: 'https://picsum.photos/id/338/200/200',
      platform: 'douyin',
      category: '文化',
      description: '新东方直播间，知识带货',
      douyinRoomId: '',
      followers: 9200000,
      createTime: now
    },
    {
      id: '4',
      name: 'PDD',
      avatar: 'https://picsum.photos/id/91/200/200',
      platform: 'bilibili',
      category: '游戏',
      description: '前职业选手，英雄联盟主播',
      douyinRoomId: '',
      followers: 8800000,
      createTime: now
    },
    {
      id: '5',
      name: '冯提莫',
      avatar: 'https://picsum.photos/id/64/200/200',
      platform: 'bilibili',
      category: '音乐',
      description: '知名音乐主播，歌声动听',
      douyinRoomId: '',
      followers: 4500000,
      createTime: now
    }
  ]
}
