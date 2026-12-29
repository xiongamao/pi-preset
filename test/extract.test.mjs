import assert from "node:assert/strict";
import test from "node:test";

import orcaWorkerNamer, {
  buildSessionName,
  extractTaskId,
  extractTaskTitle,
  isOrcaDispatchPreamble,
} from "../extensions/orca-worker-namer.ts";

const SAMPLE_PREAMBLE = `You are working inside Orca, a multi-agent IDE. You are a dispatched worker.
Your coordinator's Orca session ID is: orca_session_id:00000000-0000-0000-0000-000000000001
Your task ID is: task_example001
Your Orca session ID is: orca_session_id:00000000-0000-0000-0000-000000000002
Configured model=mock/mock-model. If asked, quote these settings without guessing.

The coordinator cannot see this chat. Reach it with the \`orca orchestration\` commands
below: ask, report a blocker, and finish with one worker_done; it needs no progress mail unless
the task asks.

=== CLI COMMANDS ===

  orca orchestration send --from orca_session_id:... --type worker_done --subject '<short status>' --body '<3-sentence summary>' --task-id task_example001 --outcome succeeded

---

=== TASK ===
任务：Fix worker session naming in resume picker

## Background
- Keep unnamed Orca worker sessions readable in the Pi resume list.
`;

test("recognizes a sample Orca worker preamble", () => {
  assert.equal(isOrcaDispatchPreamble(SAMPLE_PREAMBLE), true);
  assert.equal(extractTaskId(SAMPLE_PREAMBLE), "task_example001");
});

test("accepts a leading BOM and whitespace before the Orca opening line", () => {
  const withBom = `\uFEFF\n  ${SAMPLE_PREAMBLE}`;
  assert.equal(isOrcaDispatchPreamble(withBom), true);
  assert.equal(extractTaskId(withBom), "task_example001");
});

test("does not match ordinary user messages", () => {
  assert.equal(isOrcaDispatchPreamble("你好，帮我看看这个 bug"), false);
  assert.equal(isOrcaDispatchPreamble("任务：普通聊天里提到任务不算 Orca 派单"), false);
  assert.equal(
    isOrcaDispatchPreamble("=== TASK ===\n任务：这只是普通文本\nYour task ID is: task_example999"),
    false,
  );
  assert.equal(
    isOrcaDispatchPreamble(
      "我在文章里引用了这段开场白 You are working inside Orca, a multi-agent IDE. 但这不是派单",
    ),
    false,
  );
  assert.equal(
    isOrcaDispatchPreamble(
      "You are working inside Orca, a multi-agent IDE.\n这是普通讨论，没有任务 ID。",
    ),
    false,
  );
});

test("extracts task title from === TASK === body and cleans common prefixes", () => {
  assert.equal(extractTaskTitle(SAMPLE_PREAMBLE), "Fix worker session naming in resume picker");
  assert.equal(
    extractTaskTitle("=== TASK ===\n# 修复权限配置文档\n\n## 背景"),
    "修复权限配置文档",
  );
  assert.equal(
    extractTaskTitle("=== TASK ===\n**任务：** 整理研发笔记\nmore"),
    "整理研发笔记",
  );
  assert.equal(
    extractTaskTitle("=== TASK ===\n> 1. 先做 A，再做 B"),
    "1. 先做 A，再做 B",
  );
});

test("truncates long titles to 64 code points with an ellipsis", () => {
  const long = "一".repeat(80);
  const title = extractTaskTitle(`=== TASK ===\n${long}`);
  assert.ok(title);
  assert.equal(Array.from(title).length, 64);
  assert.ok(title.endsWith("…"));
});

test("falls back to a 任务：label line when there is no === TASK === marker", () => {
  assert.equal(
    extractTaskTitle("some header\n任务：从无标记正文提取标题\nmore"),
    "从无标记正文提取标题",
  );
});

test("builds [orca] names and falls back to task ID without body title", () => {
  assert.equal(
    buildSessionName("=== TASK ===\n# Hello world"),
    undefined,
    "a fragment without the Orca preamble must not match",
  );

  const preambleNoBody = `You are working inside Orca, a multi-agent IDE. You are a dispatched worker.
Your task ID is: task_example002\n\n=== TASK ===\n\n`;
  assert.equal(buildSessionName(preambleNoBody), "[orca] task_example002");

  const preambleWithTitle = `${preambleNoBody.replace(
    "Your task ID is: task_example002",
    "Your task ID is: task_example003",
  )}任务：修复会话命名\n`;
  assert.equal(buildSessionName(preambleWithTitle), "[orca] 修复会话命名");
});

test("extension names only unnamed sessions, once, and never overwrites", async () => {
  function createFakePi(initialName) {
    let name = initialName;
    const handlers = new Map();
    const writes = [];
    return {
      pi: {
        on(event, handler) {
          handlers.set(event, handler);
        },
        getSessionName() {
          return name;
        },
        setSessionName(next) {
          writes.push(next);
          name = next;
        },
      },
      async emit(event) {
        const handler = handlers.get("before_agent_start");
        assert.ok(handler, "before_agent_start handler must be registered");
        await handler(event);
      },
      setName(next) {
        name = next;
      },
      get name() {
        return name;
      },
      writes,
    };
  }

  // Scenario 1: dispatch preamble names the session.
  const s1 = createFakePi(undefined);
  orcaWorkerNamer(s1.pi);
  await s1.emit({ type: "before_agent_start", messageType: "user", prompt: SAMPLE_PREAMBLE });
  assert.equal(s1.name, buildSessionName(SAMPLE_PREAMBLE));
  assert.deepEqual(s1.writes, [buildSessionName(SAMPLE_PREAMBLE)]);

  // Scenario 2: later turns in the same session never write again.
  await s1.emit({ type: "before_agent_start", messageType: "user", prompt: "继续下一步" });
  await s1.emit({
    type: "before_agent_start",
    messageType: "user",
    prompt: SAMPLE_PREAMBLE.replace("task_example001", "task_other999"),
  });
  assert.equal(s1.writes.length, 1);
  assert.equal(s1.name, buildSessionName(SAMPLE_PREAMBLE));

  // Scenario 3: ordinary messages never trigger a write.
  const s2 = createFakePi(undefined);
  orcaWorkerNamer(s2.pi);
  await s2.emit({ type: "before_agent_start", messageType: "user", prompt: "普通用户消息" });
  await s2.emit({ type: "before_agent_start", messageType: "user", prompt: "再聊一轮" });
  assert.equal(s2.name, undefined);
  assert.equal(s2.writes.length, 0);

  // Scenario 4: an existing name is never overwritten.
  const s3 = createFakePi("用户手动命名");
  orcaWorkerNamer(s3.pi);
  await s3.emit({ type: "before_agent_start", messageType: "user", prompt: SAMPLE_PREAMBLE });
  assert.equal(s3.name, "用户手动命名");
  assert.equal(s3.writes.length, 0);

  // Even if that name is cleared later, the previously named session is skipped.
  s3.setName(undefined);
  await s3.emit({ type: "before_agent_start", messageType: "user", prompt: SAMPLE_PREAMBLE });
  assert.equal(s3.name, undefined);
  assert.equal(s3.writes.length, 0);

  // Scenario 5: non-user events are ignored and do not consume the one-shot guard.
  const s4 = createFakePi(undefined);
  orcaWorkerNamer(s4.pi);
  await s4.emit({
    type: "before_agent_start",
    messageType: "custom",
    prompt: "not a user message",
  });
  await s4.emit({
    type: "before_agent_start",
    messageType: "user",
    prompt: `${SAMPLE_PREAMBLE}\n`,
  });
  assert.equal(s4.writes.length, 1);
  assert.equal(s4.name, buildSessionName(SAMPLE_PREAMBLE));
});
