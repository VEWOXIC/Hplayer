---
name: holyplayer
description: 通过 MCP 连接本地 HolyPlayer 媒体库，浏览和搜索图片/视频、管理标签与 Stack、设置喜欢/屏蔽、做 AI 语义检索和 AI 辅助打标。当用户要求整理本地媒体、批量打标、归类、查找相似画面或查看媒体库时使用。
---

# HolyPlayer 媒体库管理

这个 Skill 让 Agent 通过 HolyPlayer 自带的 stdio MCP 服务操作本地媒体库。HolyPlayer 必须先运行，MCP 服务只连接 127.0.0.1。

## 何时使用

- 用户让你看看本地媒体库里有什么、按条件筛选、找某个视频/图片。
- 用户要批量打标签、整理 Stack、设置封面、喜欢/屏蔽。
- 用户要用自然语言找画面、找相似、看 AI 标签候选。
- 用户要你“辅助管理”媒体库，但不希望手动点界面。

## 前置检查

1. 调用 holyplayer_status。如果没有返回，说明 HolyPlayer 没启动或 MCP 配置不对；让用户先打开 HolyPlayer.exe，不要尝试启动窗口或改端口。
2. 调用 holyplayer_sources 确认有哪些源、哪些启用。
3. 需要刷新时调用 holyplayer_scan；扫描只读文件，不移动、不删除。
4. AI 功能先调用 holyplayer_ai_status；indexed=0 时提示用户在 HolyPlayer 的 AI 面板建立索引，不要假装有结果。

## 核心原则

- **先读后写。** 任何写操作前，先用 list_items / list_stacks / list_tags 拿到真实 id，并让用户确认范围。
- **不猜 id。** 媒体 id 是 16 位十六进制；不要用文件名或序号拼。
- **小批量试。** 先处理 3–10 个，确认结果后再扩大。assign_tag 一次最多 1000 个 id。
- **手动标签优先。** AI 只写弱标签，不覆盖手动标签；不要用 AI 结果替换用户已有标签。
- **不删文件。** MCP 故意不暴露删除媒体、删除源、合并源和导入下载；这些必须让用户在界面里做。
- **不打开窗口。** MCP 是后台连接；不要启动浏览器、资源管理器或播放器来“验证”。
- **写操作没有撤销栈。** 删除标签会移除关联；屏蔽会让媒体从默认视图和随机池消失。操作前说清楚影响。

## 常用流程

### 浏览与筛选

1. holyplayer_status
2. holyplayer_list_items，参数按需：
   - query：文件名 / 路径 / Stack 名
   - kind：image / video
   - tag：标签 id 或名称
   - liked / blocked：true / false
   - stack：Stack id
   - sort：newest / oldest / name / size / duration
   - limit / offset：分页
3. 需要详情：holyplayer_get_item。
4. 需要 Stack 结构：holyplayer_list_stacks。

### 打标签

1. holyplayer_list_tags 看已有标签，避免重名。
2. 需要新建：holyplayer_create_tag，name 用简短中文或英文。
3. 用 list_items 找候选，把 id 列表给用户确认。
4. holyplayer_assign_tag，ids 数组，tagId 或 tagName，value=true。
5. 需要移除：同一工具 value=false。
6. 需要删除整个标签：holyplayer_delete_tag；提醒会移除所有关联，但不删媒体。

### 整理 Stack

1. list_items 找到成员。
2. holyplayer_merge_items 合并；至少 2 个 id。
3. 加入已有 Stack：holyplayer_add_to_stack。
4. 移出一个：holyplayer_remove_from_stack。
5. 拆散：holyplayer_split_stack。
6. 封面：holyplayer_set_cover，coverId 必须是成员。

### 喜欢 / 屏蔽

- holyplayer_set_flags，ids 数组，liked / blocked 布尔值。
- 屏蔽不是删除；用户打开“显示已屏蔽媒体”仍能看到，也可以把“已屏蔽”当系统标签只筛出它们。
- 批量屏蔽前确认用户真的想让它从默认视图消失。

### AI 语义

1. holyplayer_ai_status 确认 installed、running、indexed。
2. 搜索：holyplayer_ai_search，query 用自然语言；结果带 score，长视频带 segmentStart（最佳片段起点）。
3. 找相似：holyplayer_ai_similar，id 用真实媒体 id。
4. AI 标签预览：holyplayer_ai_preview_tag，tagId 或 tagName；返回候选、推荐阈值、直方图。
5. 用户确认后再 holyplayer_ai_apply_tag；只写弱标签。
6. 如果返回“还没有建立语义索引”，让用户在 HolyPlayer 里建立索引，不要反复重试。

## 安全边界

允许：

- 读取状态、源、媒体、Stack、标签、统计。
- 创建/分配/删除标签。
- 喜欢/屏蔽。
- 合并/拆分 Stack、设置封面。
- 扫描源。
- AI 搜索、相似、标签预览与应用。

禁止 / 不提供：

- 删除媒体文件。
- 删除媒体源。
- 合并媒体源（会移动文件）。
- 下载或导入外部链接。
- 打开资源管理器、播放器、浏览器窗口。
- 修改 HolyPlayer 的 AI 模型或安装运行时。

如果用户要求这些，说明需要他们在 HolyPlayer 界面里手动确认。

## 输出建议

- 汇报时给媒体名、类型、日期、Stack、标签，不要只给 id。
- 批量操作后给数量摘要：成功多少、跳过多少、失败多少。
- AI 结果说明是相似度排序，不是绝对概率；门槛是相对最佳匹配的百分比。
- 不确定时先给候选列表，让用户选，不要直接写。

## 配置

MCP 配置和工具细节见仓库的 doc/mcp.md。典型配置：

    {
      "mcpServers": {
        "holyplayer": {
          "command": "C:/HolyPlayer/runtime/node.exe",
          "args": ["C:/HolyPlayer/mcp/server.mjs"],
          "env": { "HOLYPLAYER_URL": "http://127.0.0.1:43110" }
        }
      }
    }

如果系统有 Node.js 18+，command 可用 node。端口默认自动探测 43110–43119。
