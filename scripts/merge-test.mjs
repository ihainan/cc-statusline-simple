#!/usr/bin/env node
// usage.json 全局快照的合并规则测试(run: npm run merge-test)。
//
// rate_limits 是账号全局的,但每个会话报的是"它自己上一次 API 响应时"的值。
// 闲置会话也会因终端聚焦/resize/resume 而重绘状态栏,交回一份可能几天前的旧
// 数字——它绝不能把活跃会话写下的高值拉低;而 Anthropic 中途重置额度时,新的
// 低值又必须能被采纳。两者的取舍全在 persistUsage 的 mergeWindow 里,规则改动
// 容易顾此失彼(本测试即为此而写),故把两类场景都钉死在这里。
//
// 每个场景用独立的临时 HOME,互不干扰,也不碰真实的 ~/.claude/cc-statusline。
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// CSL_CLI 可指向临时构建产物,先测再覆盖正在使用的 dist/cli.js。
const CLI = process.env.CSL_CLI || fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const now = Math.floor(Date.now() / 1000);
const WEEK = now + 3 * 86400;   // 本周窗口,尚未重置
const PAST = now - 3600;        // 已过期的 5h 窗口
const FIVE = now + 3600;        // 仍有效的 5h 窗口

function setup({ stored, history }) {
  const home = mkdtempSync(join(tmpdir(), "csl-home-"));
  const dir = join(home, ".claude", "cc-statusline");
  mkdirSync(dir, { recursive: true });
  if (stored) writeFileSync(join(dir, "usage.json"), JSON.stringify(stored));
  for (const [sid, recs] of Object.entries(history || {})) {
    writeFileSync(join(dir, `usage-${sid}.jsonl`), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  return { home, dir };
}

function render({ home, sessionId, weeklyUsed, fiveUsed, fiveEpoch }) {
  const input = {
    session_id: sessionId,
    model: { id: "claude-opus-5", display_name: "Opus" },
    rate_limits: {
      seven_day: { used_percentage: weeklyUsed, resets_at: WEEK },
      ...(fiveUsed == null ? {} : { five_hour: { used_percentage: fiveUsed, resets_at: fiveEpoch ?? PAST } }),
    },
  };
  const r = spawnSync("node", [CLI], { input: JSON.stringify(input), env: { ...process.env, HOME: home }, encoding: "utf8" });
  if (r.status !== 0) throw new Error("cli failed: " + r.stderr);
}

function weeklyOf(dir) {
  return JSON.parse(readFileSync(join(dir, "usage.json"), "utf8")).weekly?.used_percentage;
}

const win = (used, epoch = WEEK) => ({ used_percentage: used, remaining_percentage: 100 - used, resets_at_epoch: epoch, resets_at_raw: epoch, resets_in_seconds: epoch - now });
const cases = [];

// 1) 真实 bug:闲置会话 B(两天前读数 56)重绘,不得覆盖活跃会话写下的 86
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(86) },
    history: { B: [{ updated_at: now - 172800, session_id: "B", five_hour: null, weekly: win(56) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 56 });
  cases.push(["闲置会话重绘不覆盖", weeklyOf(dir), 86]);
}

// 2) 真实的额度中途重置:活跃会话 B 自己从 90 掉到 40,应被采纳
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(90) },
    history: { B: [{ updated_at: now - 60, session_id: "B", five_hour: null, weekly: win(90) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 40 });
  cases.push(["真实重置(自己看到下跌)被采纳", weeklyOf(dir), 40]);
}

// 3) 全新会话首次读数(无历史),重置后启动也能拉低
{
  const { home, dir } = setup({ stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(86) } });
  render({ home, sessionId: "C", weeklyUsed: 30 });
  cases.push(["新会话首次读数被采纳", weeklyOf(dir), 30]);
}

// 4) 正常增长:活跃会话报出更高值,照常更新
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(86) },
    history: { A: [{ updated_at: now - 60, session_id: "A", five_hour: null, weekly: win(86) }] },
  });
  render({ home, sessionId: "A", weeklyUsed: 87 });
  cases.push(["正常增长照常更新", weeklyOf(dir), 87]);
}

// 5) 并发活跃会话差一两个点(各自按自己上一次响应报数):保持最大值
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(86) },
    history: { B: [{ updated_at: now - 60, session_id: "B", five_hour: null, weekly: win(84) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 85 });
  cases.push(["并发小幅落后读数保持最大值", weeklyOf(dir), 86]);
}

// 6) 每周正常到点重置:新窗口(更晚的 epoch)+ 低用量,立即采纳
{
  const NEXT = WEEK + 7 * 86400;
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(92) },
    history: { B: [{ updated_at: now - 60, session_id: "B", five_hour: null, weekly: win(92) }] },
  });
  const r = spawnSync("node", [CLI], {
    input: JSON.stringify({ session_id: "B", model: { id: "claude-opus-5" }, rate_limits: { seven_day: { used_percentage: 3, resets_at: NEXT } } }),
    env: { ...process.env, HOME: home }, encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr);
  cases.push(["每周到点重置(新窗口)被采纳", weeklyOf(dir), 3]);
}

// 7) 中途重置,看到它的会话上一条记录属于上一周(不可比):按当前值采纳
{
  const PREV_WEEK = WEEK - 7 * 86400;
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(86) },
    history: { B: [{ updated_at: now - 8 * 86400, session_id: "B", five_hour: null, weekly: win(70, PREV_WEEK) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 12 });
  cases.push(["跨周老会话观察到的重置被采纳", weeklyOf(dir), 12]);
}

// 8) 回归:闲置覆盖(同窗口旧读数)仍被挡住
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(86) },
    history: { B: [{ updated_at: now - 172800, session_id: "B", five_hour: null, weekly: win(20) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 20 });
  cases.push(["闲置覆盖(大差值)仍被挡住", weeklyOf(dir), 86]);
}

// 9) 真实 bug(升级套餐中途重置):重置已被采纳(全局 0),升级前闲置的会话重绘
//    交回旧的 98——其 5h 窗口恰好过期掉出,不能因此被当成新读数把全局抬回去
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: win(1, FIVE), weekly: win(0) },
    history: { B: [{ updated_at: now - 7200, session_id: "B", five_hour: win(38, PAST), weekly: win(98) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 98, fiveUsed: 38, fiveEpoch: PAST });
  cases.push(["重置后闲置会话重放旧高值不回抬", weeklyOf(dir), 0]);
}

// 10) 同上,闲置会话 5h 仍有效、数字没变:同样不回抬
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: win(1, FIVE), weekly: win(0) },
    history: { B: [{ updated_at: now - 600, session_id: "B", five_hour: win(30, FIVE), weekly: win(93) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 93, fiveUsed: 30, fiveEpoch: FIVE });
  cases.push(["重置后闲置会话(5h 未过期)不回抬", weeklyOf(dir), 0]);
}

// 11) 卡死自愈:全局已被旧高值污染(93),活跃会话自己一直是低值(4),
//     拿到新响应(5h 16->17)时应把全局拉回 5
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "X", five_hour: win(16, FIVE), weekly: win(93) },
    history: { A: [{ updated_at: now - 60, session_id: "A", five_hour: win(16, FIVE), weekly: win(4) }] },
  });
  render({ home, sessionId: "A", weeklyUsed: 5, fiveUsed: 17, fiveEpoch: FIVE });
  cases.push(["被污染的全局值由活跃会话新读数纠正", weeklyOf(dir), 5]);
}

// 12) 闲置会话 5h 过期掉出(changeKey 变了)且周读数偏低:不得拉低(旧 ownDrop 防的场景)
{
  const { home, dir } = setup({
    stored: { updated_at: now, session_id: "A", five_hour: null, weekly: win(86) },
    history: { B: [{ updated_at: now - 172800, session_id: "B", five_hour: win(10, PAST), weekly: win(56) }] },
  });
  render({ home, sessionId: "B", weeklyUsed: 56, fiveUsed: 10, fiveEpoch: PAST });
  cases.push(["闲置会话 5h 过期不算新读数", weeklyOf(dir), 86]);
}

let bad = 0;
for (const [name, got, want] of cases) {
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: 期望 ${want}, 实际 ${got}`);
}
process.exit(bad ? 1 : 0);
