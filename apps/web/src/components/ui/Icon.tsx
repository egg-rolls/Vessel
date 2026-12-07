import type { ReactNode } from 'react';
import { cn } from './cn';

/** 消息操作 / 输入框里使用的图标。只做内联 SVG，颜色继承 `currentColor`。 */
export type IconName =
  | 'copy'
  | 'edit'
  | 'retry'
  | 'send'
  | 'resend'
  | 'transcript'
  | 'reply'
  | 'quote'
  | 'retract'
  | 'delete'
  | 'chevron'
  | 'attach'
  | 'check'
  | 'archive'
  | 'interrupt'
  | 'share'
  | 'github'
  | 'microsoft'
  | 'gitee'
  | 'eye'
  | 'eyeOff'
  | 'refresh'
  | 'stop';

/** 纸飞机：`send`（输入框发送键）与 `resend`（重发消息）共用同一支笔形。 */
const PLANE = (
  <>
    <path d="M13.5 2.5 2.5 7.25l4.75 1.5 1.5 4.75z" />
    <path d="M7.25 8.75 13.5 2.5" />
  </>
);

const PATHS: Record<IconName, ReactNode> = {
  /** 输入框右下角发送键（圆形图标按钮，见 `ComposerSendButton`）。 */
  send: PLANE,
  copy: (
    <>
      <rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.5" />
      <path d="M10.75 3.75v-1a1 1 0 0 0-1-1h-6.5a1 1 0 0 0-1 1v6.5a1 1 0 0 0 1 1h1" />
    </>
  ),
  edit: (
    <>
      <path d="M10.9 2.4a1.55 1.55 0 0 1 2.2 2.2L5.6 12.1l-3 .9.9-3z" />
      <path d="M9.9 3.4l2.2 2.2" />
    </>
  ),
  retry: (
    <>
      <path d="M13.25 8a5.25 5.25 0 1 1-1.55-3.72" />
      <path d="M13.25 2.75v3.25H10" />
    </>
  ),
  transcript: (
    <>
      <path d="M4 2.25h5.5l3 3v8.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3.25a1 1 0 0 1 1-1Z" />
      <path d="M9.25 2.5v3h3" />
      <path d="M5.75 8.5h4.5M5.75 11h4.5" />
    </>
  ),
  reply: (
    <>
      <path d="M6.25 3.5 2.75 7l3.5 3.5" />
      <path d="M2.75 7h6.5A3.75 3.75 0 0 1 13 10.75v2" />
    </>
  ),
  /**
   * 引号：消息「引用」（q-message-quote）。实心双引号 ❝ —— 与 reply（回复箭头）
   * 区分：引用是「指向哪一句」，不是「回一条」。fill 就地覆盖描边继承。
   */
  quote: (
    <path
      fill="currentColor"
      stroke="none"
      d="M6.9 3.2C4.2 4.3 2.6 6.3 2.6 8.9c0 2.1 1.3 3.6 3.1 3.6 1.6 0 2.8-1.2 2.8-2.8 0-1.5-1.1-2.7-2.6-2.7-.3 0-.6.05-.85.15.35-1.3 1.35-2.4 2.75-3.15l-.9-.8Zm6.5 0c-2.7 1.1-4.3 3.1-4.3 5.7 0 2.1 1.3 3.6 3.1 3.6 1.6 0 2.8-1.2 2.8-2.8 0-1.5-1.1-2.7-2.6-2.7-.3 0-.6.05-.85.15.35-1.3 1.35-2.4 2.75-3.15l-.9-.8Z"
    />
  ),
  retract: (
    <>
      <path d="M2.75 6.25h7.5a3 3 0 0 1 0 6H7" />
      <path d="M5.25 3.5 2.5 6.25l2.75 2.75" />
    </>
  ),
  /**
   * 垃圾桶：Team 消息的「删除」键（原「撤回」）。语义是删除该消息投进成员收件箱的
   * 那一份（inbox 真删）+ 视图隐藏，不是「撤回来还能再发」—— 图形用垃圾桶而不是
   * 撤回箭头，与 `retract`（条带取消排队那颗）区分开。
   */
  delete: (
    <>
      <path d="M2.75 4.25h10.5" />
      <path d="M6.25 4.25V3a.75.75 0 0 1 .75-.75h2a.75.75 0 0 1 .75.75v1.25" />
      <path d="M4.25 4.25l.6 8.5a1 1 0 0 0 1 .95h4.3a1 1 0 0 0 1-.95l.6-8.5" />
      <path d="M6.75 7v4M9.25 7v4" />
    </>
  ),
  resend: PLANE,
  /** 展开 / 收起指示（details 的 summary 右侧，随 open 旋转 90°）。 */
  chevron: <path d="M6.5 4.5 10.5 8l-4 3.5" />,
  /** 回形针：附件语义字形（file-ref P3 起宿主无自绘入口，留作通用图标资产）。 */
  attach: (
    <path d="M15.01 7.74 8.58 14.17a4.2 4.2 0 0 1-5.95-5.95l6.44-6.44a2.8 2.8 0 0 1 3.96 3.96l-6.44 6.44a1.4 1.4 0 0 1-1.98-1.98l5.94-5.94" />
  ),
  /**
   * 对勾：唯一的「已完成 / 已处理」图形（排队条带的第三颗键用它）。
   *
   * 为什么不复用 `chevron`：那个在 StreamCard 卡头已经是展开 / 收起，同一个箭头表示
   * 「我已处理」会被读成「展开」——而这个动作不可逆，图形语义错了代价比多一条 path 高。
   */
  check: <path d="M3 8.5 6.25 11.75 13 4.75" />,
  /**
   * 归档盒：「取消 hold / 留档」那一颗（条带上 agent 源的卡）。
   *
   * 为什么不复用 `retract`（取消排队那颗）：那个的语义是「撤回来、别发了」，而 recall 对
   * 非 human 源是 unhold —— 消息不删、退回可读 unread，只是不再 hold 住。图形选「入档」，
   * 与「撤回」区分开，名字（`chat.pending.unhold`）说的是同一件事。
   */
  archive: (
    <>
      <rect x="2" y="2.75" width="12" height="3" rx="0.75" />
      <path d="M3.25 5.75v6.25a1.25 1.25 0 0 0 1.25 1.25h7a1.25 1.25 0 0 0 1.25-1.25V5.75" />
      <path d="M6.5 8.75h3" />
    </>
  ),
  /**
   * 闪电：「打断插入」那一颗（条带上 human 源用户消息卡的第四颗键）。
   *
   * 语义是「打断当前 run、把这条立刻插到队首」—— 一个用户主动的即刻动作，不是错误，
   * 所以色调走次要档（`composerQuietIconTone`）而非 danger 红。为什么不复用既有字形：
   * `send`/`resend` 是输入框发送 / 重发，`retry` 是「再发一次」，`retract` 是「撤回来」，
   * `check` 是「已处理」—— 没有一个读作「打断并插队」，借形会误导（与 check/archive
   * 不借 chevron/retract 同一原则）。闪电是「即刻 / 抢占」的通用图形，与四颗兄弟键区分开。
   */
  interrupt: <path d="M9 1.5 3.75 8.5H7l-.75 6L12.25 7H8.75L9 1.5Z" />,
  /** iOS 分享按钮（方框 + 上箭头）：安装指引手动步骤的内联图标（q-mobile-ux-p1）。 */
  share: (
    <>
      <path d="M8 2.25v8" />
      <path d="M5.5 4.75 8 2.25l2.5 2.5" />
      <path d="M5.75 6.25h-1.5a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1v-6a1 1 0 0 0-1-1h-1.5" />
    </>
  ),
  /**
   * GitHub 标记（登录页按钮左侧的品牌图形）。
   *
   * **实心**图标：官方 Octocat 轮廓本身就是面，描边化会失去辨识度。
   * `fill`/`stroke` 在 path 上就地覆盖（SVG 属性的优先级高于 `<svg>` 上的继承）。
   */
  github: (
    <path
      fill="currentColor"
      stroke="none"
      d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
    />
  ),
  /**
   * Microsoft 标记（登录页按钮左侧）。官方四色方块的单色版：四块 6×6 方片留 2 单位缝，
   * 在 16 的 viewBox 里正好铺满。
   */
  microsoft: (
    <>
      <rect x="1" y="1" width="6" height="6" fill="currentColor" stroke="none" />
      <rect x="9" y="1" width="6" height="6" fill="currentColor" stroke="none" />
      <rect x="1" y="9" width="6" height="6" fill="currentColor" stroke="none" />
      <rect x="9" y="9" width="6" height="6" fill="currentColor" stroke="none" />
    </>
  ),
  /**
   * Gitee 标记（登录页按钮左侧）。圆形徽标 + 镂空「G」；路径取自 simple-icons 的
   * 24 单位画稿，整体缩到 16 的 viewBox（描边关闭，只留填充）。
   */
  gitee: (
    <g transform="scale(0.6666667)">
      <path
        fill="currentColor"
        stroke="none"
        d="M11.984 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.016 0zm6.09 5.333c.328 0 .593.266.592.593v1.482a.594.594 0 0 1-.593.592H9.777c-.982 0-1.778.796-1.778 1.778v5.63c0 .327.266.592.593.592h5.63c.982 0 1.778-.796 1.778-1.778v-.296a.593.593 0 0 0-.592-.593h-4.15a.592.592 0 0 1-.592-.592v-1.482a.593.593 0 0 1 .593-.592h6.815c.327 0 .593.265.593.592v3.408a4 4 0 0 1-4 4H5.926a.593.593 0 0 1-.593-.593V9.778a4.444 4.444 0 0 1 4.445-4.444h8.296Z"
      />
    </g>
  ),
  /**
   * 眼睛：密文字段的「显示」键（master key 输入框右侧唯一显隐入口）。
   *
   * 轮廓 + 瞳孔；`eyeOff` = 同一只眼加一道斜杠（已显示 → 点它收起），两者共用
   * 同一组轮廓路径，斜杠单独一条 path —— 状态切换时外轮廓不跳形。
   */
  eye: (
    <>
      <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
      <path d="M2.5 13.5 13.5 2.5" />
    </>
  ),
  /**
   * 循环箭头：列表页的「刷新」（团队列表移动端用图标钮，桌面仍是文字钮）。
   *
   * 形状取 feather `refresh-cw` 的 24 画稿缩到 16（描边继承）；与 `retry`（消息
   * 重发，单支回转箭头）区分 —— 这个是「重新拉一遍列表」，语义是整页数据。
   */
  refresh: (
    <>
      <path d="M15.3 2.7v4h-4" />
      <path d="M.7 13.3v-4h4" />
      <path d="M2.4 6a6 6 0 0 1 9.9-2.2L15.3 6.7M.7 9.3l3 2.9A6 6 0 0 0 13.6 10" />
    </>
  ),
  /**
   * 实心方块：停止键（运行中，发送键左侧的「停止生成」）。
   *
   * 媒体键的通用「停」符号 —— 与发送的纸飞机同尺寸，一眼可辨；实心（fill 覆盖
   * svg 的 `fill="none"`）是为了在 danger 色描边下仍有足够面积，不退化成空心框。
   */
  stop: <rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.5" fill="currentColor" />,
};

export function Icon({
  name,
  size,
  className,
}: {
  name: IconName;
  /**
   * 边长（px），缺省 16 = 今天的 `size-4`。只改图标盒子，不改 viewBox：描边
   * （`stroke-width: 1.5` 用户单位）会随盒子等比缩放，所以缩小一档也会略微变细。
   * 传了 size 就不再挂 `size-4`，靠内联 width/height 定尺寸 —— 调用点仍然不传
   * className 尺寸类（40+ 处既有约定不变）。
   */
  size?: number;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={cn('flex-none', size === undefined && 'size-4', className)}
      style={size === undefined ? undefined : { width: size, height: size }}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name]}
    </svg>
  );
}
