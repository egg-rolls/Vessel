# 贡献指南

1. 从 `main` 切分支，一个分支一个关注点。
2. 提交信息用 [Conventional Commits](https://www.conventionalcommits.org/)：`feat(core): ...` / `fix(tui): ...` / `docs: ...`。
3. 提交前跑：`bun run typecheck`、`bunx @biomejs/biome ci .` —— 两项必须全过（CI 同样跑这两项 + `bun run build`；另有跨平台、web、examples、mock 冒烟）。
4. 开 PR，填模板，等审查。
5. 合并用 **squash merge**，不直接 push `main`。
6. 发布只由维护者通过 tag `v*` 触发；贡献者不打 tag、不执行 `version.ts` 写模式。流程见 [docs/operations/RELEASE.md](docs/operations/RELEASE.md)。

> 内部维护者（1）走本地 squash 到 `main` 后一次 push；外部贡献按上面的分支 + PR 流程走。
> 两者都遵守“一个分支一个关注点”和 squash 语义。

写代码前先读 [AGENTS.md](AGENTS.md)（红线与分层准入）、[docs/architecture/INDEX.md](docs/architecture/INDEX.md)（架构事实）与 [docs/FILE-MANAGEMENT.md](docs/FILE-MANAGEMENT.md)（路径与文件归属）。

## 新人路径 / good first issue

- **新人上手**：先读 AGENTS.md（红线）→ docs/architecture/INDEX.md（架构事实）→ 挑一个小范围、有明确验收的 issue 练手；一个分支一个关注点，填 issue 模板。
- **good first issue 指引**：维护者标注适合新人的 issue（小范围/明确验收/低耦合）；贡献者从这类 issue 入手熟悉流程（分支 → Conventional Commits → typecheck+biome → PR → squash merge）。
- **诚实纪律社区化**：issue/PR 含**证据锚点栏**（代码 file:line / 实测读数 / 日志），无锚点结论不收；量化读数无实测标【待测】不写死数字；推荐/宣称附**反证条件**（什么证据会推翻它，见 issue 模板）。

<!-- good-first-issue labels 运营现态离线未核（GitHub labels 不可离线核），诚实注记不预宣称已有该标签运营；标签运营候维护者核实。 -->

发现安全漏洞见 [SECURITY.md](SECURITY.md)，勿开公开 issue。
