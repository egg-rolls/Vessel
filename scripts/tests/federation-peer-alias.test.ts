/**
 * 回归测试：federation 对端别名寻址（q-federation-peer-alias）。
 *
 * 判据来源：`docs/dev/design/address-resolution.md`（outer·4862053c）§4 八条断言。
 * 三条底线（用户 + main 点过，不可放宽）：
 * 1. 别名只在**已登记 peers**内唯一匹配；
 * 2. 重复 / 歧义一律 fail-loud（`ambiguous_*`），**不按序取第一**；
 * 3. 上 wire 的永远是**全 node_id**（展开后上 wire，日志留痕）。
 *
 * 断言编号与规格一一对应（§4.1…§4.8）；负控（§4.2 / §4.5 / §4.6）必须是红的。
 * 零生产写：纯函数 + 注入 stub（fake fetch / stub agent / stub store），不碰真配置、
 * 不连真 LLM、不发真网络。
 */
import { describe, expect, it } from 'bun:test';
import type {
  AgentService,
  FederationAddressPlacement,
  FederationSendPort,
  TeamAgentSendResult,
} from '../../packages/agent/src/index';
import { createTeamService } from '../../packages/agent/src/team-service';
import type { TeamStore } from '../../packages/agent/src/types/team';
import { validateFederation } from '../../packages/config/src/validator/models';
import {
  type FederationPeerAlias,
  formatFederationAddress,
  type ResolveNodeAliases,
  resolveAddress,
} from '../../src/federation/federation-address';
import { resolveFederationOptions } from '../../src/federation/federation-config';
import { createFederationSendPort } from '../../src/federation/federation-send-port';

// ── 常量 ────────────────────────────────────────────────

/** 本机 node_id（形如真 uuid；NODE_ID_RE 只校验字符集）。 */
const LOCAL_NODE = '7181ed6c-5ec2-479e-9400-fcd54b480de5';
/** 对端 node_id（`canary` 别名指向它）。 */
const PEER_NODE = '7377657b-1111-4222-8333-444455556666';

/** 一个已登记别名：`canary → PEER_NODE:vessel`。 */
const CANARY: FederationPeerAlias = { name: 'canary', node_id: PEER_NODE, team_id: 'vessel' };

/** 本机身份 + 本机 team 清单（`vessel` 存在，`canary` 不存在）。 */
function localContext(over: Partial<ResolveNodeAliases> = {}): ResolveNodeAliases {
  return {
    nodeId: LOCAL_NODE,
    name: 'soulkiller',
    localTeamIds: ['vessel'],
    peerAliases: [CANARY],
    ...over,
  };
}

function expectInvalid(
  result: ReturnType<typeof resolveAddress>,
  code: string,
): { kind: 'invalid'; code: string; message: string; team_id?: string } {
  if (result.kind !== 'invalid') throw new Error(`expected invalid ${code}, got ${result.kind}`);
  expect(result.code).toBe(code);
  return result;
}

// ── §4.1 别名 2 段 ⇒ 展开成对端全 node_id + team_id ─────────

describe('§4.1 peers 别名 2 段 → remote(全 node_id, 登记 team)', () => {
  it('p@canary（本机无同名 team）解析成 remote 且已是 canonical 全形', () => {
    const result = resolveAddress('qa@canary', localContext());
    expect(result.kind).toBe('remote');
    if (result.kind !== 'remote') return;
    expect(result.address.node_id).toBe(PEER_NODE);
    expect(result.address.team_id).toBe('vessel');
    expect(result.address.principal).toBe('qa');
    // wire 上永远是这个全形（别名本身不出网）。
    expect(formatFederationAddress(result.address)).toBe(`qa@${PEER_NODE}:vessel`);
  });

  it('别名大小写不敏感（CANARY → canary）', () => {
    const result = resolveAddress('qa@CANARY', localContext());
    expect(result.kind).toBe('remote');
    if (result.kind !== 'remote') return;
    expect(result.address.node_id).toBe(PEER_NODE);
  });

  it('3 段 node 段用别名：remote(peer.node_id, 段内 team) —— 段内 team 为权威', () => {
    const result = resolveAddress('qa@canary:ops', localContext());
    expect(result.kind).toBe('remote');
    if (result.kind !== 'remote') return;
    expect(result.address.node_id).toBe(PEER_NODE);
    // §2.2-② / PM 裁定：写什么 team 就上什么，不改成 peer 登记值（不让下游静默纠正）。
    expect(result.address.team_id).toBe('ops');
  });
});

// ── §4.2 负控：本机 team 与别名撞车 ⇒ ambiguous_segment ────

describe('§4.2 本机 team 与 peers 别名同名 → ambiguous_segment（负控必红）', () => {
  it('两者都命中 ⇒ 拒发，不取其一', () => {
    const result = resolveAddress(
      'qa@canary',
      localContext({ localTeamIds: ['canary', 'vessel'] }),
    );
    const invalid = expectInvalid(result, 'ambiguous_segment');
    // 消息里两种解释与两条可抄的全形地址都在（§5）。
    expect(invalid.message).toContain('registered peer alias');
    expect(invalid.message).toContain(`qa@${LOCAL_NODE}:canary`);
    expect(invalid.message).toContain(`qa@${PEER_NODE}:vessel`);
  });

  it('本机 team 命中但别名不命中 ⇒ 仍是本机（现状行为不动）', () => {
    const result = resolveAddress('qa@canary', localContext({ peerAliases: [] }));
    expect(result.kind).toBe('local_member');
    if (result.kind !== 'local_member') return;
    expect(result.team_id).toBe('canary');
  });
});

// ── §4.3 unknown_team 候选非空 ───────────────────────────

describe('§4.3 2 段都不命中 → unknown_team（候选非空）', () => {
  it('列出本机 team 与已登记别名，并给可抄的全形', () => {
    const result = resolveAddress('qa@nope', localContext());
    const invalid = expectInvalid(result, 'unknown_team');
    expect(invalid.message).toContain('vessel'); // 本机 team 候选
    expect(invalid.message).toContain('canary'); // 别名候选
    expect(invalid.message).toContain('qa@<node_id>:<team_id>');
  });

  it('human 也走同一条别名路（不因 principal 是 human 就短路成本机）', () => {
    const result = resolveAddress('human@canary', localContext());
    expect(result.kind).toBe('remote');
    if (result.kind !== 'remote') return;
    expect(result.address.node_id).toBe(PEER_NODE);
    expect(result.address.principal).toBe('human');
  });
});

// ── §4.4 3 段全形零回归 ──────────────────────────────────

describe('§4.4 3 段与今日行为逐条零回归', () => {
  it('本机 node_id → local_member（node 段归一化成本机）', () => {
    const result = resolveAddress(`qa@${LOCAL_NODE}:vessel`, localContext());
    expect(result.kind).toBe('local_member');
    if (result.kind !== 'local_member') return;
    expect(result.node_id).toBe(LOCAL_NODE);
    expect(result.team_id).toBe('vessel');
  });

  it('本机展示名 → local_member', () => {
    expect(resolveAddress('qa@soulkiller:vessel', localContext()).kind).toBe('local_member');
  });

  it('本机 node_id ≥8 位 hex 中间段前缀 → local_member（compact 档可回信）', () => {
    const prefix = LOCAL_NODE.slice(0, 8);
    expect(resolveAddress(`qa@${prefix}:vessel`, localContext()).kind).toBe('local_member');
  });

  it('human@<本机>:<team> → local_human（保留 principal 不变）', () => {
    const result = resolveAddress(`human@${LOCAL_NODE}:vessel`, localContext());
    expect(result.kind).toBe('local_human');
    if (result.kind !== 'local_human') return;
    expect(result.team_id).toBe('vessel');
  });

  it('human@<team> → local_human（2 段本机）', () => {
    const result = resolveAddress('human@vessel', localContext());
    expect(result.kind).toBe('local_human');
    if (result.kind !== 'local_human') return;
    expect(result.team_id).toBe('vessel');
  });

  it('裸 name → local_agent（不升级到别的 team / 节点）', () => {
    const result = resolveAddress('qa', localContext());
    expect(result.kind).toBe('local_agent');
    if (result.kind !== 'local_agent') return;
    expect(result.principal).toBe('qa');
  });

  it('真远端全 node_id 原样透传（既不是本机也不是别名）', () => {
    const other = '99999999-8888-4777-8666-555544443333';
    const result = resolveAddress(`qa@${other}:ops`, localContext());
    expect(result.kind).toBe('remote');
    if (result.kind !== 'remote') return;
    expect(result.address.node_id).toBe(other);
    expect(result.address.team_id).toBe('ops');
  });

  it('远端 node 段不放开短前缀（仍是远端透传，不猜别名）', () => {
    const result = resolveAddress(`qa@7377657b:ops`, localContext());
    expect(result.kind).toBe('remote');
    if (result.kind !== 'remote') return;
    expect(result.address.node_id).toBe('7377657b');
  });
});

// ── §4.5 负控：@node:team ⇒ unsupported_team_broadcast ─────

describe('§4.5 @node:team（无 principal）→ unsupported_team_broadcast，零投递', () => {
  it('解析侧直接报该码（不是 federation_invalid_address）', () => {
    const result = resolveAddress(`@${PEER_NODE}:vessel`, localContext());
    const invalid = expectInvalid(result, 'unsupported_team_broadcast');
    expect(invalid.team_id).toBe('vessel');
    expect(invalid.message).toContain(`<principal>@${PEER_NODE}:vessel`);
  });

  it('Team 层拒发：报码 + 本机 roster 前 5，且不写日志 / 不 dispatch', async () => {
    const calls: string[] = [];
    const team = teamServiceStub({
      calls,
      rosterNames: ['main', 'qa', 'arch', 'canary', 'ops', 'x'],
    });
    const result = await sent(team, '@soulkiller:vessel');
    expect(result.status).toBe('error');
    if (result.status !== 'error') return;
    expect(result.code).toBe('unsupported_team_broadcast');
    expect(result.reason).toContain('no principal');
    // roster 由唯一排序来源排好（compareRoster），只取前 5。
    expect(result.reason).toContain('roster: arch, canary, main, ops, qa');
    // 零投递：没有写日志、没有 dispatch、没有走 federation。
    expect(calls).toEqual([]);
  });

  it('team 不在本机 ⇒ 只给解释，不假装知道对端 roster', async () => {
    const calls: string[] = [];
    const team = teamServiceStub({ calls, rosterNames: [] });
    const result = await sent(team, '@7377657b-1111-4222-8333-444455556666:ops');
    expect(result.status).toBe('error');
    if (result.status !== 'error') return;
    expect(result.code).toBe('unsupported_team_broadcast');
    expect(result.reason).not.toContain('roster:');
    expect(calls).toEqual([]);
  });
});

// ── §4.6 负控：别名重复 ⇒ fail-loud ──────────────────────

describe('§4.6 peers 别名重复 → ambiguous_peer_alias（不按序取第一）', () => {
  const duplicated: FederationPeerAlias[] = [
    CANARY,
    { name: 'Canary', node_id: '99999999-8888-4777-8666-555544443333', team_id: 'ops' },
  ];

  it('2 段命中多条 ⇒ 拒发，并列出全部候选', () => {
    const result = resolveAddress('qa@canary', localContext({ peerAliases: duplicated }));
    const invalid = expectInvalid(result, 'ambiguous_peer_alias');
    expect(invalid.message).toContain(PEER_NODE);
    expect(invalid.message).toContain('99999999-8888-4777-8666-555544443333');
  });

  it('3 段 node 段命中多条 ⇒ 同样拒发（同一码）', () => {
    const result = resolveAddress('qa@canary:vessel', localContext({ peerAliases: duplicated }));
    expectInvalid(result, 'ambiguous_peer_alias');
  });

  it('端口层也 fail-loud：rejected + 不发任何请求', async () => {
    const requests: string[] = [];
    const port = createFederationSendPort({
      federation: {
        peers: [
          { ...peerEntry('canary', PEER_NODE), tokenEnv: 'T1' },
          { ...peerEntry('Canary', '99999999-8888-4777-8666-555544443333'), tokenEnv: 'T2' },
        ],
      },
      nodeId: LOCAL_NODE,
      env: { T1: 'token-1', T2: 'token-2' },
      fetchImpl: fakeFetch((input) => {
        requests.push(String(input));
        return okResponse();
      }),
    });
    const result = await port.send({
      from: `qa@${LOCAL_NODE}:vessel`,
      to: 'qa@canary',
      content: 'hi',
    });
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') return;
    expect(result.code).toBe('ambiguous_peer_alias');
    expect(requests).toEqual([]);
  });
});

// ── §4.7 别名全缺省 ⇒ 与今日逐字一致 ─────────────────────

describe('§4.7 peers[].name 全缺省 ⇒ 全部行为与今日一致', () => {
  const legacy = (over: Partial<ResolveNodeAliases> = {}): ResolveNodeAliases =>
    localContext({ peerAliases: [], ...over });

  it('2 段恒本机（不做 team 存在性判定）', () => {
    const result = resolveAddress('qa@nosuchteam', legacy({ localTeamIds: ['vessel'] }));
    expect(result.kind).toBe('local_member');
    if (result.kind !== 'local_member') return;
    expect(result.team_id).toBe('nosuchteam');
    expect(result.node_id).toBe(LOCAL_NODE);
  });

  it('2 段 team 字符集错 → 仍是 federation_invalid_address', () => {
    expectInvalid(resolveAddress('qa@NoSuchTeam', legacy()), 'federation_invalid_address');
  });

  it('「本机无该 team」在 Team 层仍是 team_not_found（逐字兼容）', async () => {
    const calls: string[] = [];
    const team = teamServiceStub({ calls, rosterNames: [] });
    const result = await sent(team, 'qa@nosuchteam');
    expect(result.status).toBe('error');
    if (result.status !== 'error') return;
    expect(result.code).toBe('team_not_found');
    expect(calls).toEqual([]);
  });

  it('3 段零别名时行为不变（本机命中 / 远端透传）', () => {
    expect(resolveAddress(`qa@${LOCAL_NODE}:vessel`, legacy()).kind).toBe('local_member');
    const remote = resolveAddress(`qa@${PEER_NODE}:vessel`, legacy());
    expect(remote.kind).toBe('remote');
    if (remote.kind !== 'remote') return;
    expect(remote.address.node_id).toBe(PEER_NODE);
  });
});

// ── §4.8 别名空 / 非空两分支的错误码差异（预期行为，两支都要断言）──

describe('§4.8 同一条 p@nosuchteam：别名空/非空错误码差异是预期行为', () => {
  it('别名非空 ⇒ unknown_team（附非空候选）', () => {
    const invalid = expectInvalid(resolveAddress('qa@nosuchteam', localContext()), 'unknown_team');
    expect(invalid.message).toContain('canary');
  });

  it('别名空 ⇒ local_member（落到 Team 层报 team_not_found）', () => {
    const result = resolveAddress('qa@nosuchteam', localContext({ peerAliases: [] }));
    expect(result.kind).toBe('local_member');
  });

  it('端口 resolve：两分支给出的码不同，且都不是静默成功', () => {
    const withAlias = portStub({ name: 'canary' });
    const withoutAlias = portStub({});
    const a = withAlias.resolve('qa@nosuchteam', { localTeamIds: ['vessel'] });
    const b = withoutAlias.resolve('qa@nosuchteam', { localTeamIds: ['vessel'] });
    expect(a.kind).toBe('invalid');
    expect(b.kind).toBe('local_member');
    if (a.kind !== 'invalid') return;
    expect(a.code).toBe('unknown_team');
  });
});

// ── §5 回显与 wire 留痕 ─────────────────────────────────

describe('§5 发送回显 canonical 全形 + wire 展开留痕', () => {
  it('端口 send：wire 上是对端全 node_id，且发出 expansion 事件', async () => {
    const bodies: unknown[] = [];
    const expansions: unknown[] = [];
    const port = createFederationSendPort({
      federation: { peers: [{ ...peerEntry('canary', PEER_NODE), tokenEnv: 'T1' }] },
      nodeId: LOCAL_NODE,
      env: { T1: 'token-1' },
      fetchImpl: fakeFetch((_input, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')));
        return okResponse();
      }),
      onAddressExpanded: (event) => expansions.push(event),
    });
    const result = await port.send({
      from: `qa@${LOCAL_NODE}:vessel`,
      to: 'qa@canary',
      content: 'hi',
    });
    expect(result.status).toBe('queued');
    const body = bodies[0] as { to?: { principal?: string; node_id?: string; team_id?: string } };
    // 底线 3：别名不出网，wire 恒走全 node_id。
    expect(body.to?.node_id).toBe(PEER_NODE);
    expect(body.to?.team_id).toBe('vessel');
    expect(body.to?.principal).toBe('qa');
    expect(expansions).toEqual([
      {
        input: 'qa@canary',
        principal: 'qa',
        node_id: PEER_NODE,
        team_id: 'vessel',
        via: 'alias',
      },
    ]);
  });

  it('Team 层回显 canonical（resolved_to 不是别名原文）', async () => {
    const wireTargets: string[] = [];
    const team = teamServiceStub({
      calls: [],
      rosterNames: [],
      federation: fakePort({
        resolve: () => ({ kind: 'remote', resolved_to: `qa@${PEER_NODE}:vessel` }),
        send: async (input) => {
          wireTargets.push(input.to);
          return { status: 'queued', message_id: 'm-1' };
        },
      }),
    });
    const result = await sent(team, 'qa@canary');
    expect(result.status).toBe('queued');
    if (result.status !== 'queued') return;
    expect(result.resolved_to).toBe(`qa@${PEER_NODE}:vessel`);
    expect(wireTargets).toEqual([`qa@${PEER_NODE}:vessel`]);
  });

  it('本机 team 命中时仍就地投递（别名功能不改变本机行为）', async () => {
    const calls: string[] = [];
    const team = teamServiceStub({
      calls,
      rosterNames: ['ops'],
      federation: fakePort({
        resolve: () => ({ kind: 'local_member', principal: 'ops', team_id: 'vessel' }),
      }),
    });
    const result = await sent(team, 'ops@vessel');
    expect(result.status).toBe('queued');
    if (result.status !== 'queued') return;
    expect(result.resolved_to).toBe('agent-ops');
    // 本机投递：写 mention 日志 + dispatch 一次，**不出网**（fakePort.send 未被调用即证）。
    expect(calls).toEqual(['appendLog', 'dispatch']);
  });
});

// ── 配置面：peers[].name 解析 ────────────────────────────

describe('配置面 peers[].name（可选 additive）', () => {
  it('name 透传到运行时 peer；空串视同未登记', () => {
    const { options, issues } = resolveFederationOptions({
      federation: {
        peers: [
          { ...peerEntry('canary', PEER_NODE), tokenEnv: 'T1' },
          { ...peerEntry('', '99999999-8888-4777-8666-555544443333'), tokenEnv: 'T2' },
        ],
      },
      nodeId: LOCAL_NODE,
      env: { T1: 'token-1', T2: 'token-2' },
    });
    expect(issues).toEqual([]);
    expect(options.peers[0]?.name).toBe('canary');
    expect(options.peers[1]?.name).toBeUndefined();
  });

  it('name 形状非法 ⇒ 该 peer fail-closed 丢弃（不给半成品别名）', () => {
    const { options, issues } = resolveFederationOptions({
      federation: { peers: [{ ...peerEntry('bad name', PEER_NODE), tokenEnv: 'T1' }] },
      nodeId: LOCAL_NODE,
      env: { T1: 'token-1' },
    });
    expect(options.peers).toEqual([]);
    expect(issues).toEqual([{ peer: `${PEER_NODE}:vessel`, reason: 'invalid_config' }]);
  });

  it('validator：name 形状非法 / 重复别名都是配置错误（配置期就 fail-loud）', () => {
    const errors: { path: string; message: string }[] = [];
    validateFederation(
      {
        peers: [
          { ...peerEntry('canary', PEER_NODE), tokenEnv: 'T1' },
          {
            ...peerEntry('Canary', '99999999-8888-4777-8666-555544443333'),
            tokenEnv: 'T2',
          },
        ],
      },
      errors,
      LOCAL_NODE,
    );
    const aliasErrors = errors.filter((error) => error.path.endsWith('.name'));
    expect(aliasErrors).toHaveLength(1);
    expect(aliasErrors[0]?.message).toContain('duplicate federation peer alias "Canary"');

    const shapeErrors: { path: string; message: string }[] = [];
    validateFederation(
      { peers: [{ ...peerEntry('bad name', PEER_NODE), tokenEnv: 'T1' }] },
      shapeErrors,
      LOCAL_NODE,
    );
    expect(shapeErrors.some((error) => error.path.endsWith('.name'))).toBe(true);
  });

  it('validator：name 是合法新键（不再报「not a valid federation peer key」）', () => {
    const errors: { path: string; message: string }[] = [];
    validateFederation(
      { peers: [{ ...peerEntry('canary', PEER_NODE), tokenEnv: 'T1' }] },
      errors,
      LOCAL_NODE,
    );
    expect(errors.filter((error) => error.message.includes('not a valid'))).toEqual([]);
  });
});

// ── 测试脚手架 ─────────────────────────────────────────

/**
 * `TeamService.send` 的返回是 `TeamAgentSendResult | SendResult`（wake 模式会返回后者）；
 * 本文件的断言全部落在 Team 结果分支，收窄在这里一次性做，别在每个用例里重复。
 */
async function sent(
  team: ReturnType<typeof createTeamService>,
  to: string,
): Promise<TeamAgentSendResult> {
  return (await team.send({
    from_session_id: 's1',
    to,
    content: 'hi',
  })) as TeamAgentSendResult;
}

/** 注入 `fetchImpl` 用（Bun 的 `typeof fetch` 还要求 `preconnect`，这里收窄一次）。 */
function fakeFetch(
  handler: (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return handler as unknown as typeof fetch;
}

function okResponse(): Response {
  return new Response(JSON.stringify({ ok: true, message_id: 'm-1', cursor: 'c-1' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** 一条 peer 配置（只写寻址相关字段；token 由调用方补）。 */
function peerEntry(
  name: string,
  nodeId: string,
): {
  nodeId: string;
  teamId: string;
  name?: string;
  url: string;
  tokenEnv?: string;
} {
  return {
    nodeId,
    teamId: 'vessel',
    ...(name === '' ? {} : { name }),
    url: 'http://127.0.0.1:5999',
  };
}

/** 只用于 `resolve` 的端口（不涉及网络）。 */
function portStub(peer: { name?: string }): FederationSendPort {
  return createFederationSendPort({
    federation: {
      peers: [{ ...peerEntry(peer.name ?? '', PEER_NODE), tokenEnv: 'T1' }],
    },
    nodeId: LOCAL_NODE,
    env: { T1: 'token-1' },
  });
}

/** 手写端口（断言 Team 层如何用 placement / 回显）。 */
function fakePort(over: {
  resolve: (to: string) => FederationAddressPlacement;
  send?: FederationSendPort['send'];
}): FederationSendPort {
  return {
    nodeId: LOCAL_NODE,
    resolve: over.resolve,
    lookup: async () => ({ candidates: [], timedOut: false }),
    send: over.send ?? (async () => ({ status: 'queued', message_id: 'm-fake' })),
  };
}

/**
 * Team 层 stub：只给 `send` 早期路径需要的依赖（identify / list / store.get），
 * 并把任何真实投递动作记进 `calls` —— 负控用它断言「零投递」。
 */
function teamServiceStub(input: {
  calls: string[];
  rosterNames: string[];
  federation?: FederationSendPort;
}): ReturnType<typeof createTeamService> {
  const caller = {
    id: 'agent-qa',
    name: 'qa',
    team_id: 'vessel',
    membership: 'present' as const,
    presence: 'live' as const,
    session_id: 's1',
  };
  const roster = input.rosterNames.map((name, index) => ({
    id: `agent-${name}`,
    agent_id: `agent-${name}`,
    name,
    team_id: 'vessel',
    membership: 'present' as const,
    presence: 'live' as const,
    session_id: `s-${index}`,
  }));
  const agent = {
    identify: async () => caller,
    list: async () => [caller, ...roster],
    currentConversation: () => undefined,
    subscribe: () => () => undefined,
    dispatch: async () => {
      input.calls.push('dispatch');
      return { status: 'queued', message_id: 'm-dispatch', resolution: 'live' as const };
    },
  } as unknown as AgentService;
  const record = { team_id: 'vessel', name: 'vessel', workspace: '/tmp/vessel-alias-test' };
  const store = {
    get: (teamId: string) => (teamId === 'vessel' ? record : undefined),
    list: () => [record],
    policy: () => undefined,
    appendLog: async () => {
      input.calls.push('appendLog');
    },
    readLog: async () => [],
    readLogWindow: async () => ({ entries: [], hasMore: false }),
    ensureForWorkspace: async () => record,
    seed: async () => undefined,
    create: async () => ({ record, deduplicated: false }),
    update: async () => record,
    archive: async () => record,
    setSpawnFrozen: async () => record,
  } as unknown as TeamStore;
  return createTeamService({
    tenantId: 'tenant-test',
    agent,
    store,
    ...(input.federation !== undefined ? { federation: input.federation } : {}),
  });
}
