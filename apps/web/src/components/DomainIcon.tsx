// biome-ignore-all lint/a11y/noSvgWithoutTitle: decorative icons are marked aria-hidden
import type { Domain } from '../app/router';

/** 领域图标（内联 SVG，无依赖；颜色继承 currentColor）。 */
export function DomainIcon({ domain }: { domain: Domain }) {
  const common = {
    width: 18,
    height: 18,
    viewBox: '0 0 20 20',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    focusable: 'false' as const,
  };
  switch (domain) {
    case 'chat':
      return (
        <svg {...common}>
          <path d="M3.5 4.5h13v9h-7l-4 3v-3h-2z" />
        </svg>
      );
    case 'pending':
      // 收件箱：一个开口盒子 + 一条待处理横线。
      return (
        <svg {...common}>
          <path d="M3.2 11.5 5.6 4.5h8.8l2.4 7v4H3.2z" />
          <path d="M3.2 11.5h3.6l.9 1.8h4.6l.9-1.8h3.6" />
        </svg>
      );
    case 'hub':
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="2.2" />
          <circle cx="10" cy="10" r="5.2" />
          <circle cx="10" cy="10" r="8" />
        </svg>
      );
    case 'gateway':
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="3" />
          <path d="M10 2.5v4.5M10 13v4.5M2.5 10H7M13 10h4.5" />
        </svg>
      );
    case 'nodes':
      return (
        <svg {...common}>
          <rect x="4" y="3.5" width="12" height="5" rx="1" />
          <rect x="4" y="11.5" width="12" height="5" rx="1" />
          <path d="M6.8 6h.01M6.8 14h.01" />
        </svg>
      );
    case 'teams':
      return (
        <svg {...common}>
          <circle cx="7.5" cy="7" r="2.6" />
          <path d="M3.2 16.2c0-2.4 1.9-4.2 4.3-4.2s4.3 1.8 4.3 4.2" />
          <circle cx="14.2" cy="8" r="1.9" />
          <path d="M12.8 12.5c1.9.3 3.3 1.8 3.3 3.7" />
        </svg>
      );
    case 'agents':
      return (
        <svg {...common}>
          <circle cx="10" cy="7" r="2.8" />
          <path d="M4.5 16.2c0-3 2.5-5.4 5.5-5.4s5.5 2.4 5.5 5.4" />
        </svg>
      );
    case 'runs':
      return (
        <svg {...common}>
          <circle cx="10" cy="10" r="6.5" />
          <path d="M9 7.4 12.6 10 9 12.6z" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'tools':
      return (
        <svg {...common}>
          <path d="M12.2 3.2a3.8 3.8 0 0 0-4.9 4.9L3.6 11.8a1.6 1.6 0 0 0 2.2 2.2l3.7-3.7a3.8 3.8 0 0 0 4.9-4.9l-2 2-1.9-.5-.5-1.9z" />
        </svg>
      );
    case 'mcp':
      return (
        <svg {...common}>
          <circle cx="5" cy="10" r="2.2" />
          <circle cx="15" cy="5.5" r="2.2" />
          <circle cx="15" cy="14.5" r="2.2" />
          <path d="M7.1 9.2 12.9 6.3M7.1 10.8l5.8 2.9" />
        </svg>
      );
    case 'channels':
      return (
        <svg {...common}>
          <path d="M3.5 6.5h4l9 3.5-9 3.5h-4z" />
          <path d="M6.5 13.5v3l3-2" />
        </svg>
      );
    case 'pluginHost':
      // 宿主容器：机箱盒 + 分隔线 + 插槽线（与 plugins 的拼图区分）。
      return (
        <svg {...common}>
          <rect x="3.5" y="4.5" width="13" height="11" rx="1.2" />
          <path d="M3.5 10h13" />
          <path d="M6 7.2h3M6 12.8h3" />
          <path d="M13.5 7.2h.01M13.5 12.8h.01" />
        </svg>
      );
    case 'capabilities':
      // 闪电：能力 = 能量（与 tools 的扳手区分）。
      return (
        <svg {...common}>
          <path d="M11 2.5 4.5 11h4.5l-1 6.5 6.5-8.5h-4.5z" />
        </svg>
      );
    case 'visual':
      // 眼睛：视觉 = 观看（与 settings 的滑块区分）。
      return (
        <svg {...common}>
          <path d="M2.8 10C4.6 6.8 7 5.2 10 5.2s5.4 1.6 7.2 4.8c-1.8 3.2-4.2 4.8-7.2 4.8S4.6 13.2 2.8 10Z" />
          <circle cx="10" cy="10" r="2.4" />
        </svg>
      );
    case 'designLab':
      return (
        <svg {...common}>
          <path d="M10 3.2a6.8 6.8 0 1 0 0 13.6h1.4a1.6 1.6 0 0 0 1.6-1.6c0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.1 0-.9.7-1.6 1.6-1.6h1.8a3.6 3.6 0 0 0 3.6-3.6C18.2 5.1 14.6 3.2 10 3.2Z" />
          <circle cx="6.6" cy="8.1" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="9.6" cy="5.9" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="13" cy="6.7" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'plugins':
      return (
        <svg {...common}>
          <path d="M7.5 3.5h5v2.2a1.8 1.8 0 1 0 0 3.6v2.2h-5z" />
          <path d="M3.5 7.5v5h2.2a1.8 1.8 0 1 1 3.6 0h2.2v-5" />
          <path d="M11.5 16.5v-2.2h2.2a1.8 1.8 0 1 0 0-3.6h-2.2" />
        </svg>
      );
    case 'observe':
      return (
        <svg {...common}>
          <path d="M3 16.5h14" />
          <path d="M5.5 13.5V9" />
          <path d="M10 13.5V5" />
          <path d="M14.5 13.5V7.5" />
        </svg>
      );
    case 'kanban':
      // 三列看板：外框 + 两条列分隔线 + 各列一张卡片短线。
      return (
        <svg {...common}>
          <rect x="3" y="3.5" width="14" height="13" rx="1.2" />
          <path d="M7.7 3.5v13M12.3 3.5v13" />
          <path d="M4.8 6.5h1.4M9.3 6.5h1.4M13.8 6.5h1.4" />
          <path d="M4.8 9.5h1.4M9.3 9.5h1.4" />
        </svg>
      );
    case 'settings':
      return (
        <svg {...common}>
          <path d="M4 6h12" />
          <path d="M4 14h12" />
          <circle cx="8" cy="6" r="1.8" fill="var(--surface)" />
          <circle cx="13" cy="14" r="1.8" fill="var(--surface)" />
        </svg>
      );
    case 'mine':
      // 「我的」：单人头像轮廓（与 agents 多人区分；q-mobile-ui-restructure M2）。
      return (
        <svg {...common}>
          <circle cx="10" cy="6.6" r="3.1" />
          <path d="M3.8 16.4c0-3.2 2.8-5.6 6.2-5.6s6.2 2.4 6.2 5.6" />
        </svg>
      );
  }
}
