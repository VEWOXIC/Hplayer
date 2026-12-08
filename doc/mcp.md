# HolyPlayer MCP 接入

HolyPlayer 自带一个零依赖的 stdio MCP 服务：**mcp/server.mjs**。它把 HolyPlayer 的本地 HTTP API 包装成 MCP 工具，让支持 MCP 的 Harness / Agent 直接查看媒体库、搜索、打标签、整理 Stack 和做 AI 语义检索。

MCP 服务不启动界面，也不替代 HolyPlayer 主程序。**先打开 HolyPlayer.exe，再启动 Agent。**

## 1. 前置条件

- HolyPlayer 正在运行（独立窗口或开发模式都可以）。
- MCP 客户端支持 stdio 传输。
- 不需要安装任何 npm 包。
- 如果客户端用系统 Node.js，需要 Node.js 18+；也可以直接使用 HolyPlayer 自带的 runtime/node.exe。

## 2. 配置

在 MCP 客户端配置里加入一个 stdio server。以常见的 mcpServers 结构为例：

    {
      "mcpServers": {
        "holyplayer": {
          "command": "C:/HolyPlayer/runtime/node.exe",
          "args": ["C:/HolyPlayer/mcp/server.mjs"],
          "env": {
            "HOLYPLAYER_URL": "http://127.0.0.1:43110"
          }
        }
      }
    }

把路径换成你的实际 HolyPlayer 目录。Windows 下 JSON 使用正斜杠或双反斜杠都可以。

如果系统已经装了 Node.js 18+，也可以写：

    {
      "mcpServers": {
        "holyplayer": {
          "command": "node",
          "args": ["C:/HolyPlayer/mcp/server.mjs"]
        }
      }
    }

### 端口

默认会自动探测 127.0.0.1 的 43110–43119。HolyPlayer 使用动态端口，所以通常不需要配置 HOLYPLAYER_URL。

如果自动探测失败，显式指定：

- HOLYPLAYER_URL=http://127.0.0.1:43110
- 或 HOLYPLAYER_PORT=43110

环境变量只在 MCP 进程启动时读取。

## 3. 工具一览

### 只读 / 状态

| 工具 | 作用 |
| --- | --- |
| holyplayer_status | 版本、媒体数量、源、监听状态、AI 状态 |
| holyplayer_sources | 列出所有源、启用状态、路径、数量 |
| holyplayer_list_items | 分页浏览；支持文件名 / 路径 / 标签 / Stack 搜索、图片视频筛选、喜欢 / 屏蔽筛选、排序 |
| holyplayer_get_item | 单个媒体的元数据、Stack、标签、统计 |
| holyplayer_list_stacks | 列出自动 / 手动 Stack、成员和封面 |
| holyplayer_list_tags | 标签列表和手动 / 弱标签数量 |
| holyplayer_ai_status | AI 是否安装、运行、索引数量 |

### 标签与标记

| 工具 | 作用 |
| --- | --- |
| holyplayer_create_tag | 创建标签；同名幂等 |
| holyplayer_assign_tag | 给一个或多个媒体打标签 / 移除标签；默认手动，可写弱标签 |
| holyplayer_delete_tag | 删除标签并移除关联；不删媒体 |
| holyplayer_set_flags | 设置喜欢 / 屏蔽；不删媒体 |

### Stack

| 工具 | 作用 |
| --- | --- |
| holyplayer_merge_items | 把两个以上媒体合并成一个手动 Stack |
| holyplayer_add_to_stack | 把媒体加入已有 Stack，或拖到某个媒体上形成新 Stack |
| holyplayer_remove_from_stack | 从 Stack 移出一个媒体 |
| holyplayer_split_stack | 拆散 Stack |
| holyplayer_set_cover | 设置 Stack 封面 |

### AI 语义

| 工具 | 作用 |
| --- | --- |
| holyplayer_ai_search | 自然语言按画面搜索；需要已建立索引 |
| holyplayer_ai_similar | 找与某个媒体画面相似的媒体 |
| holyplayer_ai_preview_tag | 预览某个标签的 AI 候选、推荐阈值；不写入 |
| holyplayer_ai_apply_tag | 把 AI 候选应用为弱标签；不覆盖手动标签 |

### 扫描

| 工具 | 作用 |
| --- | --- |
| holyplayer_scan | 扫描一个源或全部源；只读文件，不移动、不删除 |

## 4. 推荐工作流

### 4.1 先看状态，再动数据

1. holyplayer_status
2. holyplayer_sources
3. 如果需要刷新：holyplayer_scan
4. 再 list_items / list_stacks / list_tags

不要凭记忆猜媒体 id。先用 list_items 或 ai_search 拿到 id，再调用写操作。

### 4.2 批量整理标签

1. holyplayer_list_tags 看已有标签。
2. 没有就 holyplayer_create_tag。
3. holyplayer_list_items 用 query / kind / stack 等筛选出候选。
4. 确认 id 列表后 holyplayer_assign_tag，ids 一次最多 1000 个。
5. 如果要给 AI 建议：先 holyplayer_ai_preview_tag，确认阈值和候选，再 holyplayer_ai_apply_tag。

### 4.3 把一组媒体叠成 Stack

1. holyplayer_list_items 找到成员 id。
2. holyplayer_merge_items 合并。
3. 需要封面：holyplayer_set_cover。
4. 需要拆开：holyplayer_split_stack，或 holyplayer_remove_from_stack 只移出一个。

### 4.4 语义检索

1. holyplayer_ai_status 确认 installed / running / indexed。
2. holyplayer_ai_search 用一句中文或英文描述。
3. 结果里带 score 和 segmentStart；长视频的 segmentStart 是最佳片段起点。
4. 想找相似：holyplayer_ai_similar。

## 5. 安全边界

MCP 工具只调用 HolyPlayer 的 127.0.0.1 API，不直接读文件系统。

**故意不暴露的操作：**

- 合并媒体源（会真正移动文件）。
- 删除媒体源。
- 删除媒体文件。
- 下载 / 导入外部链接。
- 打开系统资源管理器或外部播放器。

这些操作需要人在 HolyPlayer 界面里确认。Agent 可以做的是标签、喜欢 / 屏蔽、Stack 分组、封面、扫描和语义检索。

另外：

- holyplayer_delete_tag 会删除标签及关联，不会删媒体；批量操作前建议先 list_tags。
- holyplayer_set_flags 的 blocked=true 会让媒体从默认卡片墙和随机池消失，但不会删文件。
- AI 标签是弱标签；手动标签优先，不会被覆盖。
- 所有写操作都会立即持久化到 data/state.json，没有撤销栈。Agent 应先小批量试，再扩大。

## 6. 故障排查

**MCP 客户端显示 server 启动失败**

先用终端手动跑：

    C:\HolyPlayer\runtime\node.exe C:\HolyPlayer\mcp\server.mjs

正常时 stderr 会输出：

    [holyplayer-mcp] HolyPlayer MCP server v0.18.16 ready

stdout 只用于 JSON-RPC，不应该有日志。

**工具返回“没有找到正在运行的 HolyPlayer”**

先打开 HolyPlayer.exe。也可以显式设置 HOLYPLAYER_URL。

**工具返回“还没有建立语义索引”**

打开 HolyPlayer 的 AI 面板，先建立索引；或调用 holyplayer_ai_status 查看 indexed。

**AI 工具很慢**

首次搜索要加载模型，可能 10 秒以上；之后会快很多。大库索引本身也需要时间。

**端口不是 43110**

HolyPlayer 使用动态端口。MCP 会自动探测 43110–43119；如果仍失败，设置 HOLYPLAYER_PORT 为实际端口。

## 7. 给 Agent 的提示词示例

- “看一下 HolyPlayer 里现在有多少图片和视频，哪些源在启用。”
- “把所有文件名带 2026-10 的图片列出来，按时间倒序，先给我前 30 个。”
- “创建一个叫‘夜景’的标签，然后把最近 50 张暗色图片打上这个标签，先列候选让我确认。”
- “把这三个媒体合并成一个 Stack，封面用第一张。”
- “用语义搜索找‘海边日落’，只要前 20 个，告诉我哪些是视频。”
- “给‘人像’标签跑一次 AI 预览，阈值用推荐的，先不要应用。”

Agent Skill 见 [../skills/holyplayer/SKILL.md](../skills/holyplayer/SKILL.md)。
