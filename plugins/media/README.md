# plugins/media — 多模态解析插件族

> 单包：**media**（`@vessel-agent/media`）——多模态解析器：单个 `media` 工具
> （read / view / ocr / describe）处理附件 refs。作者口径见 [插件作者指南](../../docs/plugins/authoring-guide.md)；
> 运维口径见 [agents/plugins §media](../../docs/agents/plugins.md)。

## 用途

附件多模态入口：`read` 文本/PDF 抽文本（pdftotext）；`view` 图片入 blob 池 + 附件回执 surfaced，
多模态主模型直接看图（零外部后端）；`ocr` 图片 OCR（tesseract）；`describe` 多模态描述桥
（未配置则明确报错，不降级）。action 可缺省按扩展名派生（图片→view、PDF/文本→read；
ocr/describe 必须显式）。注册面：registerTool（单工具）。

## 安装

- **在默认集**（0.56.1 起 media 已转默认，OPT_IN_PLUGINS 空集，plugin-selection.ts:92）：
  装上即加载，无需写 `plugins:`；想关 `plugins: [{ name: media, enabled: false }]`。
- install 阶段探测后端：view/read(文本) 恒可用；零 CLI 后端时 warn 一次并注册缩减版工具
  （action enum 按实测后端收缩），不崩不刷屏。第三方 CLI 只检测不安装。
- 外部安装默认不可信须信任确认（ADR-099 决策 5）。

## 配置

`MediaConfig`（src/config.ts；YAML snake_case）：`enabled` / `cwd` / `allowed_roots` / `deny_paths` /
`max_file_bytes`（单文件 20 MiB）/ `max_output_bytes`（单次输出 32 KiB，超出标 truncated）/
`max_frames` / `max_page` / `timeout_ms` / `pdftotext` / `tesseract`（可执行文件指向）/ `ocr_language`。
只能收紧上限。**边界默认继承 basic-tools**：自身未配 allowed_roots/deny_paths 时装配层
（buildPluginConfigMap）填入 basic-tools 那份；显式空数组 = 明确不限制根，不被回退覆盖。

## 权限

- 路径边界复用 basic-tools `evaluatePath` / allowed_roots / deny_paths（同一套实现，不新增第二份）。
- 不声明 process/secrets 能力面；外部 CLI 只探测不安装。
- 不改写权限判定/协议语义（ADR-099 决策 5）。

## 示例

```yaml
plugins:
  - name: media
    config: { allowed_roots: ["~/work"], ocr_language: chi_sim }
```

工具调用：`media { path: "scan.png", action: "ocr" }`；`media { path: "photo.jpg" }`（缺省→view，
图片 surfaced 给主模型）；`media { path: "doc.pdf", page: 2, frames: 3 }`。

## 生命周期

- install 注册工具 + 后端探测，fail-fast（ADR-065 作用域回滚）；config 热应用重新 install
  （boundary/后端探测重跑，旁路经 loader.loadFresh 拿 cache-busted 新实例）；代码改动需重启。
- 安装 ≠ 激活；禁用/卸载对称清理（ADR-099 决策 7）。