/**
 * 壳主进程的 gateway 连接（tray 计数 / OS 通知的数据面）。
 *
 * 架构定位（architect 会签）：这是**平台级跨 node 操作**的独立消费端，与 webui
 * （页面内 sessionStorage 自管）和 mobile Web Push 是并存的多路消费端，**不合并**。
 * 鉴权 = 平台 token（ADR-101 双 token）：壳只持平台 token，node token 永不出网关
 * ——数据面走 0.58 平台代理 `/nodes/:id/**`（proxy.ts 覆写 Authorization）。
 *
 * 只消费既有方法/端点（零服务端改动、零新 RPC 命名空间，L-075 不触发）：
 * - `POST /platform/rpc`：platform.whoami / platform.nodes.list（rpc.ts:19-32 allowlist）
 * - `POST /nodes/:id/v1/rpc`：interactions.list（pending 计数 hydration）
 * - `GET /nodes/:id/v1/events?types=…`：SSE 事件流（types 显式作用域，
 *   gateway.ts:1003 口径——显式 types 过滤即放行，无需 allow_global）
 *
 * 代理关闭的部署（gateway.proxy_nodes:false）：壳原生面降级为「代理未开启」
 * 状态（tray 明示），webui 自身直连模式不受影响——诚实边界，文档叶成文。
 *
 * @module @vessel-agent/desktop/main/gateway
 */

import { EventEmitter } from 'node:events';

/** 壳关心的交互事件（permission/ask/notify 三族请求/结算对）。 */
const INTERACTION_EVENT_TYPES = [
  'tool.permission.request',
  'tool.permission.response',
  'ask.user.requested',
  'ask.user.answered',
  'notify.user.requested',
  'notify.user.acked',
] as const;

const RPC_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 30_000;

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error';

export interface PendingInteraction {
  kind: 'permission' | 'ask' | 'notify';
  requestId: string;
  sessionId?: string;
  agentId?: string;
  tool?: string;
  title?: string;
  body?: string;
  salience?: 'normal' | 'high';
  createdAt: number;
}

export interface GatewayState {
  status: ConnectionStatus;
  gatewayUrl: string;
  nodeId?: string;
  nodeName?: string;
  /** whoami 的代理能力位；false ⇒ 壳原生面降级（webui 不受影响）。 */
  proxyEnabled: boolean;
  error?: string;
  pendingCount: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * 壳 gateway 连接。事件：
 * - `state`：GatewayState 变化（tray/连接页消费）
 * - `interaction`：新 pending 交互（通知桥消费；只发请求类，不发结算类）
 */
export class ShellGateway extends EventEmitter {
  private gatewayUrl = '';
  private token = '';
  private nodeId: string | undefined;
  private nodeName: string | undefined;
  private proxyEnabled = false;
  private status: ConnectionStatus = 'idle';
  private error: string | undefined;
  private readonly pending = new Map<string, PendingInteraction>();
  private streamAbort: AbortController | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectDelay = RECONNECT_BASE_MS;
  private generation = 0;

  getState(): GatewayState {
    return {
      status: this.status,
      gatewayUrl: this.gatewayUrl,
      ...(this.nodeId !== undefined ? { nodeId: this.nodeId } : {}),
      ...(this.nodeName !== undefined ? { nodeName: this.nodeName } : {}),
      proxyEnabled: this.proxyEnabled,
      ...(this.error !== undefined ? { error: this.error } : {}),
      pendingCount: this.pending.size,
    };
  }

  /** （重）配置并连接。settings 变更/凭据变更时调用；旧连接整体作废。 */
  configure(gatewayUrl: string, token: string, preferredNodeId?: string): void {
    this.teardown();
    this.gatewayUrl = gatewayUrl.replace(/\/+$/, '');
    this.token = token;
    this.nodeId = preferredNodeId;
    this.pending.clear();
    if (this.gatewayUrl === '') {
      this.setStatus('idle');
      return;
    }
    void this.connect();
  }

  /** 断开（退出/设置清空）。 */
  teardown(): void {
    this.generation += 1;
    this.streamAbort?.abort();
    this.streamAbort = undefined;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.reconnectDelay = RECONNECT_BASE_MS;
  }

  private setStatus(status: ConnectionStatus, error?: string): void {
    this.status = status;
    this.error = error;
    this.emit('state', this.getState());
  }

  private async rpc<T>(path: string, method: string, params?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    try {
      const response = await fetch(`${this.gatewayUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Bearer 平台 token：平台侧 CSRF 闸对 bearer 鉴权豁免（webui platform/client.ts 同口径）。
          ...(this.token !== '' ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify({
          v: 1,
          id: `desktop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: controller.signal,
      });
      const body = (await response.json()) as {
        ok?: boolean;
        result?: T;
        error?: { code?: string; message?: string };
      };
      if (!response.ok || body.ok === false) {
        const code = body.error?.code ?? `http_${response.status}`;
        throw new Error(`${code}: ${body.error?.message ?? `HTTP ${response.status}`}`);
      }
      return body.result as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private async connect(): Promise<void> {
    const gen = this.generation;
    this.setStatus('connecting');
    try {
      const whoami = await this.rpc<{
        authenticated: boolean;
        mode: 'token' | 'anonymous';
        proxy?: { enabled: boolean };
      }>('/platform/rpc', 'platform.whoami');
      if (gen !== this.generation) return;
      this.proxyEnabled = whoami.proxy?.enabled === true;
      if (!this.proxyEnabled) {
        this.setStatus('error', 'proxy_disabled: 该部署关闭了 gateway.proxy_nodes，壳原生面不可用');
        return;
      }
      const list = await this.rpc<{
        nodes: Array<{ node_id: string; name: string; status: string }>;
      }>('/platform/rpc', 'platform.nodes.list');
      if (gen !== this.generation) return;
      const preferred = list.nodes.find((n) => n.node_id === this.nodeId);
      const firstUp = list.nodes.find((n) => n.status === 'up');
      const chosen = preferred ?? firstUp ?? list.nodes[0];
      if (chosen === undefined) {
        this.setStatus('error', 'no_nodes: 平台注册表里没有 node');
        return;
      }
      this.nodeId = chosen.node_id;
      this.nodeName = chosen.name;
      await this.hydratePending(gen);
      if (gen !== this.generation) return;
      this.setStatus('connected');
      this.reconnectDelay = RECONNECT_BASE_MS;
      void this.consumeEvents(gen);
    } catch (error) {
      if (gen !== this.generation) return;
      this.setStatus('error', error instanceof Error ? error.message : String(error));
      this.scheduleReconnect(gen);
    }
  }

  /** interactions.list hydration：pending 集合与 webui interactionStore 同口径（status=pending）。 */
  private async hydratePending(gen: number): Promise<void> {
    // 结果键 = interactions（methods/interactions.ts result_schema，非 items）。
    const result = await this.rpc<{ interactions?: unknown[] }>(
      `/nodes/${this.nodeId}/v1/rpc`,
      'interactions.list',
      { status: 'pending', limit: 500 },
    );
    if (gen !== this.generation) return;
    this.pending.clear();
    for (const raw of result.interactions ?? []) {
      const item = asRecord(raw);
      const kind = item.kind;
      const requestId = asString(item.request_id);
      if (requestId === undefined) continue;
      if (kind !== 'permission' && kind !== 'ask' && kind !== 'notify') continue;
      if (item.status !== 'pending') continue;
      const input = asRecord(item.input);
      const sessionId = asString(item.session_id);
      const agentId = asString(item.agent_id);
      const tool = asString(item.tool);
      this.pending.set(requestId, {
        kind,
        requestId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(agentId !== undefined ? { agentId } : {}),
        ...(tool !== undefined ? { tool } : {}),
        ...(kind === 'notify'
          ? {
              title: asString(input.title) ?? 'Vessel 通知',
              body: asString(input.body) ?? '',
              salience: input.salience === 'high' ? ('high' as const) : ('normal' as const),
            }
          : {}),
        createdAt: typeof item.created_at === 'number' ? item.created_at : Date.now(),
      });
    }
    this.emit('state', this.getState());
  }

  /** SSE 消费：fetch 流式读（主进程可带 Authorization 头，无需 query token）。 */
  private async consumeEvents(gen: number): Promise<void> {
    const controller = new AbortController();
    this.streamAbort = controller;
    const types = INTERACTION_EVENT_TYPES.join(',');
    const url = `${this.gatewayUrl}/nodes/${this.nodeId}/v1/events?types=${encodeURIComponent(types)}`;
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'text/event-stream',
          ...(this.token !== '' ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        throw new Error(`events stream HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (gen !== this.generation) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // SSE 帧以空行分隔；只消费 data: 行（hello/注释帧原样忽略）。
        let sep = buffer.indexOf('\n\n');
        while (sep !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) this.handleFrame(line.slice(6));
          }
          sep = buffer.indexOf('\n\n');
        }
      }
      // 流正常结束（服务端重启/代理断开）⇒ 重连 + 重新 hydration。
      if (gen === this.generation) this.scheduleReconnect(gen);
    } catch (error) {
      if (gen !== this.generation || controller.signal.aborted) return;
      this.setStatus('error', error instanceof Error ? error.message : String(error));
      this.scheduleReconnect(gen);
    }
  }

  private handleFrame(payload: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(payload);
    } catch {
      // benign: 非 JSON 帧（心跳/注释）不是错误，忽略。
      return;
    }
    const record = asRecord(frame);
    if (record.kind !== 'event') return;
    const event = asRecord(record.event);
    const eventType = asString(event.type);
    if (eventType === undefined) return;
    const data = asRecord(event.data);
    const requestId = asString(data.requestId);
    if (requestId === undefined) return;

    if (
      eventType === 'tool.permission.request' ||
      eventType === 'ask.user.requested' ||
      eventType === 'notify.user.requested'
    ) {
      const kind = eventType.startsWith('tool.permission')
        ? ('permission' as const)
        : eventType.startsWith('ask.')
          ? ('ask' as const)
          : ('notify' as const);
      const sessionId = asString(data.session_id);
      const agentId = asString(data.agent_id);
      const tool = asString(data.tool);
      const interaction: PendingInteraction = {
        kind,
        requestId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(agentId !== undefined ? { agentId } : {}),
        ...(tool !== undefined ? { tool } : {}),
        ...(kind === 'notify'
          ? {
              title: asString(data.title) ?? 'Vessel 通知',
              body: asString(data.body) ?? '',
              salience: data.salience === 'high' ? ('high' as const) : ('normal' as const),
            }
          : {}),
        createdAt: Date.now(),
      };
      this.pending.set(requestId, interaction);
      this.emit('state', this.getState());
      this.emit('interaction', interaction);
      return;
    }
    // 结算类（response/answered/acked）：移出 pending。
    if (this.pending.delete(requestId)) {
      this.emit('state', this.getState());
    }
  }

  private scheduleReconnect(gen: number): void {
    if (gen !== this.generation || this.reconnectTimer !== undefined) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (gen !== this.generation) return;
      void this.connect();
    }, delay);
  }
}
