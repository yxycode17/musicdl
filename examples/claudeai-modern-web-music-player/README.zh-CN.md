<div align="right">

[English](README.md) · **简体中文**

</div>

# 声轨 · Soundtrack

一个基于 [musicdl](https://github.com/CharlesPikachu/musicdl) 的现代化音乐 **搜索 / 下载 / 播放器**（Web 界面）。
支持音乐和有声搜索，音乐默认勾选 QQ 和酷我。

## 搜索与播放

各平台并行搜索，后端通过 SSE 逐条返回基本信息。每次搜索或加载更多合计新增不足 20 条时，网页最多再查两页，遇到没有新结果的页面即停止。正常完成时不播报结果数量。

搜索时并行解析歌曲和单集，每页最多为解析等待 3 秒。播放和下载直接复用已解析的地址。标有“参考”的大小来自搜索结果中的音质选项，成功解析后会显示实际大小。平台权限或网络问题可能导致部分结果无法播放。播放走后端代理，支持 Range 拖动进度。

## 运行

```bash
pip install -r requirements.txt
python app.py
# 浏览器打开 http://127.0.0.1:5000
```

可用 `PORT=8080 python app.py` 指定端口。下载的文件保存在 `downloads/<源>/` 下。

> ⚠️ 需要能正常访问各音乐平台的网络环境。本工具仅供学习研究，请尊重版权与各平台条款。

## 使用

- 顶部输入关键词搜索，结果逐条流式出现。
- 在顶部勾选平台。按 `S` 聚焦搜索框并选中已有关键词。
- 点击播放或双击行可直接点播新曲目并放到队首。点击“更多操作”（…）可选择加入播放队列或单独下载，手动加入队列只追加到队尾。
- 按 `Q` 打开播放队列，支持点播、上移、下移、移除和清空。队列由浏览器 Cookie 关联，保存在服务数据目录。重开网页时恢复顺序，不自动播放。
- 底部播放条：上一首 / 播放暂停 / 下一首、进度拖动、音量、实时频谱。
- 「词」按钮打开同步歌词面板；右下角按钮打开下载列表。
- 按 `P` 或空格播放或暂停，按 `←/→` 快退或快进 5 秒，按 `Ctrl+←/→` 切歌。Mac 用 `⌘` 代替 `Ctrl`。焦点在编辑框、下拉框、滑块、单选框、复选框或对话框内时，所有全局快捷键均交给控件处理。

## 结构

```
app.py             Flask 后端：流式搜索(SSE) / 音频代理(Range) / 封面代理 / 下载进度(SSE)
static/index.html  界面结构
static/style.css   视觉样式（深色"录音棚"主题）
static/app.js      前端逻辑：流式渲染 / Web Audio 频谱 / 同步歌词 / 下载
```

## 调整

`app.py` 顶部常量：

- `SUPPORTED_SOURCES` —— 增删音乐源、改默认开关。
- `SEARCH_SIZE_PER_SOURCE` 控制多数平台每页请求的候选数量。
- `PER_SOURCE_TIMEOUT` —— 单源超时秒数。

如需会员音质，可在 `ClientManager._build()` 里给对应源加 `default_search_cookies`，用法同 musicdl 官方文档。

## 致谢

基于 [CharlesPikachu/musicdl](https://github.com/CharlesPikachu/musicdl) 构建。所有搜索与音频解析逻辑均来自 musicdl；本项目在其之上提供了流式 Web 界面、播放器与下载体验。
