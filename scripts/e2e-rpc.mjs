import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(SCRIPT_DIR, "..");
const TEST_ROOT = path.join(PKG_DIR, ".test-sessions");
const AGENT_DIR = path.join(TEST_ROOT, "agent-dir");
const SESSIONS_ROOT = path.join(TEST_ROOT, "sessions");
const PI_BIN = process.env.PI_BIN || "pi";
const GLOBAL_SETTINGS = path.join(os.homedir(), ".pi", "agent", "settings.json");

const EXISTING_NAME = "用户手动命名";
const EXISTING_NAME_2 = "会话中途手动命名";

const ORCA_DISPATCH_PREAMBLE = `You are working inside Orca, a multi-agent IDE. You are a dispatched worker.
Your coordinator's Orca session ID is: orca_session_id:00000000-0000-0000-0000-000000000001
Your task ID is: task_example001
Your Orca session ID is: orca_session_id:00000000-0000-0000-0000-000000000002
Configured model=orca-mock/mock-model. If asked, quote these settings without guessing.

The coordinator cannot see this chat. Reach it with the \`orca orchestration\` commands
below: ask, report a blocker, and finish with one worker_done; it needs no progress mail unless
the task asks.

=== CLI COMMANDS ===

  orca orchestration send --from orca_session_id:... --type worker_done --subject '<short status>' --body '<3-sentence summary>' --task-id task_example001 --outcome succeeded

---

=== TASK ===
任务：Fix worker session naming in resume picker

## 背景与边界要求
- 验证「Orca 后台派出的未命名 Pi worker 会话自动命名」扩展。
`;

const ORCA_DISPATCH_PREAMBLE_2 = ORCA_DISPATCH_PREAMBLE.replace(
  "task_example001",
  "task_example002",
).replace(
  "任务：Fix worker session naming in resume picker",
  "任务：Another dispatch that must not overwrite the existing name",
);

const EXPECTED_S1_NAME = "[orca] Fix worker session naming in resume picker";

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function cleanEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("ORCA_") || key.startsWith("PI_")) continue;
    env[key] = value;
  }
  env.PI_OFFLINE = "1";
  return env;
}

function summarizeState(state) {
  return state?.data
    ? {
        sessionName: state.data.sessionName ?? null,
        messageCount: state.data.messageCount,
        sessionFile: state.data.sessionFile,
        sessionId: state.data.sessionId,
      }
    : state;
}

function summarizeSessionFile(sessionFile) {
  const entries = fs
    .readFileSync(sessionFile, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const types = entries.map((entry) => entry.type);
  const sessionInfo = entries
    .filter((entry) => entry.type === "session_info")
    .map((entry) => entry.name);
  let firstUserPreview = null;
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((part) => part?.type === "text")
              .map((part) => part.text)
              .join(" ")
          : "";
    firstUserPreview = text.slice(0, 120);
    break;
  }
  return {
    sessionFile,
    relativeToTestRoot: path.relative(TEST_ROOT, sessionFile),
    underTestRoot: path.resolve(sessionFile).startsWith(`${path.resolve(TEST_ROOT)}${path.sep}`),
    entryTypes: types,
    sessionInfo,
    sessionInfoCount: sessionInfo.length,
    firstUserPreview,
  };
}

class RpcSession {
  constructor(child) {
    this.child = child;
    this.records = [];
    this.waiters = [];
    this.stderr = "";
    this.stdoutBuffer = "";
    this.parseErrors = [];
    this.exitInfo = null;
    this.nextId = 1;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.stdoutBuffer += chunk;
      let newlineIndex;
      while ((newlineIndex = this.stdoutBuffer.indexOf("\n")) >= 0) {
        let line = this.stdoutBuffer.slice(0, newlineIndex);
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        try {
          this.records.push(JSON.parse(line));
        } catch (error) {
          this.parseErrors.push({ line: line.slice(0, 200), error: String(error) });
        }
      }
      this.flushWaiters();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      this.flushWaiters();
    });
  }

  flushWaiters() {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const waiter = this.waiters[i];
      const match = this.records
        .slice(waiter.fromIndex)
        .find((record) => waiter.predicate(record));
      if (match) {
        clearTimeout(waiter.timer);
        this.waiters.splice(i, 1);
        waiter.resolve(match);
      } else if (this.exitInfo) {
        clearTimeout(waiter.timer);
        this.waiters.splice(i, 1);
        waiter.reject(
          new Error(
            `Pi RPC exited before expected record (code=${this.exitInfo.code}, signal=${this.exitInfo.signal})\nstderr:\n${this.stderr}`,
          ),
        );
      }
    }
  }

  waitFor(predicate, { timeoutMs = 20000, fromIndex = this.records.length } = {}) {
    const existing = this.records
      .slice(fromIndex)
      .find((record) => predicate(record));
    if (existing) return Promise.resolve(existing);
    if (this.exitInfo) {
      return Promise.reject(
        new Error(
          `Pi RPC already exited (code=${this.exitInfo.code})\nstderr:\n${this.stderr}`,
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        fromIndex,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for Pi RPC record\nstderr:\n${this.stderr}`,
            ),
          );
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  sendCommand(command) {
    const id = command.id ?? `req-${this.nextId++}`;
    const waiter = this.waitFor(
      (record) => record.type === "response" && record.id === id,
    );
    this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    return waiter;
  }

  async getState() {
    const response = await this.sendCommand({ type: "get_state" });
    assert.equal(response.success, true, `get_state failed: ${JSON.stringify(response)}`);
    return response;
  }

  async promptAndWait(message) {
    const fromIndex = this.records.length;
    const settled = this.waitFor((record) => record.type === "agent_settled", {
      timeoutMs: 30000,
      fromIndex,
    });
    const response = await this.sendCommand({ type: "prompt", message });
    assert.equal(response.success, true, `prompt failed: ${JSON.stringify(response)}`);
    await settled;
    return response;
  }

  async close() {
    if (this.exitInfo) return this.exitInfo;
    const exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    this.child.stdin.end();
    const timeout = new Promise((_, reject) =>
      setTimeout(() => {
        if (!this.exitInfo) this.child.kill("SIGTERM");
        reject(new Error(`Pi RPC did not exit within 10000ms\nstderr:\n${this.stderr}`));
      }, 10000),
    );
    return Promise.race([exited, timeout]);
  }
}

function startMockServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        bodyBytes: Buffer.byteLength(body),
      });
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const created = Math.floor(Date.now() / 1000);
      const base = {
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        created,
        model: "mock-model",
      };
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, requests, port: address.port });
    });
  });
}

function buildRpcArgs(sessionDir, extraArgs = [], agentDir = AGENT_DIR) {
  return [
    "--mode",
    "rpc",
    "--agent-dir",
    agentDir,
    "--session-dir",
    sessionDir,
    "--provider",
    "orca-mock",
    "--model",
    "mock-model",
    "--no-tools",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-mcp",
    "--offline",
    ...extraArgs,
  ];
}

async function withPi(sessionDir, options, fn) {
  if (typeof options === "function") {
    fn = options;
    options = {};
  }
  const { extraArgs = [], agentDir = AGENT_DIR } = options;
  fs.mkdirSync(sessionDir, { recursive: true });
  const child = spawn(PI_BIN, buildRpcArgs(sessionDir, extraArgs, agentDir), {
    cwd: PKG_DIR,
    env: cleanEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rpc = new RpcSession(child);
  try {
    const result = await fn(rpc);
    const exitInfo = await rpc.close();
    return { ...result, exitInfo, stderr: rpc.stderr, parseErrors: rpc.parseErrors };
  } catch (error) {
    try {
      await rpc.close();
    } catch {}
    error.message += `\n--- pi stderr ---\n${rpc.stderr}\n--- parse errors ---\n${JSON.stringify(
      rpc.parseErrors,
    )}`;
    throw error;
  }
}

function checkScenario(condition, message, failures) {
  if (!condition) failures.push(message);
}

async function main() {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(AGENT_DIR, { recursive: true });
  fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

  const globalSettingsHashBefore = fs.existsSync(GLOBAL_SETTINGS)
    ? sha256File(GLOBAL_SETTINGS)
    : null;

  const piVersionResult = spawnSync(PI_BIN, ["--version"], {
    cwd: PKG_DIR,
    env: cleanEnv(),
    encoding: "utf8",
  });
  const piVersion = piVersionResult.stdout.trim();

  const mock = await startMockServer();
  const report = {
    startedAt: new Date().toISOString(),
    piVersion,
    packageDir: PKG_DIR,
    isolatedAgentDir: AGENT_DIR,
    testSessionsDir: TEST_ROOT,
    globalSettings: { path: GLOBAL_SETTINGS, hashBefore: globalSettingsHashBefore },
    mockProvider: { port: mock.port },
    installCheck: {},
    scenarios: [],
    failures: [],
  };

  try {
    // Install the local package into the isolated agent dir only (never global settings).
    fs.writeFileSync(
      path.join(AGENT_DIR, "models.json"),
      `${JSON.stringify(
        {
          providers: {
            "orca-mock": {
              name: "Orca Mock",
              baseUrl: `http://127.0.0.1:${mock.port}/v1`,
              api: "openai-completions",
              apiKey: "mock-api-key",
              models: [
                {
                  id: "mock-model",
                  name: "Mock Model",
                  contextWindow: 128000,
                  maxTokens: 2048,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const installResult = spawnSync(
      PI_BIN,
      ["--agent-dir", AGENT_DIR, "install", PKG_DIR],
      { cwd: PKG_DIR, env: cleanEnv(), encoding: "utf8" },
    );
    const installSettingsPath = path.join(AGENT_DIR, "settings.json");
    const installSettings = fs.existsSync(installSettingsPath)
      ? JSON.parse(fs.readFileSync(installSettingsPath, "utf8"))
      : null;
    const listResult = spawnSync(PI_BIN, ["--agent-dir", AGENT_DIR, "list"], {
      cwd: PKG_DIR,
      env: cleanEnv(),
      encoding: "utf8",
    });
    report.installCheck = {
      command: `pi --agent-dir ${AGENT_DIR} install ${PKG_DIR}`,
      exitCode: installResult.status,
      stdout: installResult.stdout.trim(),
      stderr: installResult.stderr.trim(),
      isolatedSettingsPackages: installSettings?.packages ?? null,
      isolatedListOutput: listResult.stdout.trim(),
    };
    assert.equal(installResult.status, 0, `pi install failed: ${installResult.stderr}`);
    assert.ok(
      Array.isArray(installSettings?.packages) &&
        installSettings.packages.length === 1,
      "isolated settings.json should record exactly one local package",
    );

    // Scenario 0: package loaded temporarily via `-e <dir>` in a fresh isolated agent dir.
    {
      const failures = [];
      const agentDirE = path.join(TEST_ROOT, "agent-dir-e-load");
      fs.mkdirSync(agentDirE, { recursive: true });
      fs.copyFileSync(
        path.join(AGENT_DIR, "models.json"),
        path.join(agentDirE, "models.json"),
      );
      const sessionDir = path.join(SESSIONS_ROOT, "s0-e-load");
      const result = await withPi(
        sessionDir,
        { extraArgs: ["-e", PKG_DIR], agentDir: agentDirE },
        async (rpc) => {
          const before = summarizeState(await rpc.getState());
          await rpc.promptAndWait(ORCA_DISPATCH_PREAMBLE);
          const after = summarizeState(await rpc.getState());
          return { before, after };
        },
      );
      const session = summarizeSessionFile(result.after.sessionFile);
      checkScenario(result.before.sessionName === null, "before should be unnamed", failures);
      checkScenario(
        result.after.sessionName === EXPECTED_S1_NAME,
        `after sessionName should be ${JSON.stringify(EXPECTED_S1_NAME)}, got ${JSON.stringify(result.after.sessionName)}`,
        failures,
      );
      checkScenario(
        session.sessionInfoCount === 1 && session.sessionInfo[0] === EXPECTED_S1_NAME,
        `session_info should contain exactly [${JSON.stringify(EXPECTED_S1_NAME)}], got ${JSON.stringify(session.sessionInfo)}`,
        failures,
      );
      checkScenario(session.underTestRoot, "session file must stay under .test-sessions", failures);
      report.scenarios.push({
        id: "s0-e-load",
        title: "pi -e <package dir> 临时加载 → 正确写入会话名",
        ok: failures.length === 0,
        failures,
        before: result.before,
        after: result.after,
        sessionFileEntries: session,
        stderr: result.stderr.trim(),
        parseErrors: result.parseErrors,
      });
      report.failures.push(...failures.map((f) => `s0: ${f}`));
    }

    // Scenario 1: real-shape Orca dispatch preamble -> writes a readable sessionName.
    {
      const failures = [];
      const sessionDir = path.join(SESSIONS_ROOT, "s1-orca-dispatch");
      const result = await withPi(sessionDir, async (rpc) => {
        const before = summarizeState(await rpc.getState());
        const promptResponse = await rpc.promptAndWait(ORCA_DISPATCH_PREAMBLE);
        const after = summarizeState(await rpc.getState());
        return { before, after, promptResponse: promptResponse.data };
      });
      const session = summarizeSessionFile(result.after.sessionFile);
      checkScenario(result.before.sessionName === null, "before should be unnamed", failures);
      checkScenario(
        result.after.sessionName === EXPECTED_S1_NAME,
        `after sessionName should be ${JSON.stringify(EXPECTED_S1_NAME)}, got ${JSON.stringify(result.after.sessionName)}`,
        failures,
      );
      checkScenario(
        session.sessionInfoCount === 1 && session.sessionInfo[0] === EXPECTED_S1_NAME,
        `session_info should contain exactly [${JSON.stringify(EXPECTED_S1_NAME)}], got ${JSON.stringify(session.sessionInfo)}`,
        failures,
      );
      checkScenario(session.underTestRoot, "session file must stay under .test-sessions", failures);
      checkScenario(
        (session.firstUserPreview || "").startsWith("You are working inside Orca"),
        "first user message should be the Orca preamble",
        failures,
      );
      report.scenarios.push({
        id: "s1-orca-dispatch",
        title: "Orca dispatch preamble → writes the [orca] session name",
        ok: failures.length === 0,
        failures,
        before: result.before,
        after: result.after,
        promptDisposition: result.promptResponse?.disposition,
        sessionFileEntries: session,
        stderr: result.stderr.trim(),
        parseErrors: result.parseErrors,
      });
      report.failures.push(...failures.map((f) => `s1: ${f}`));
    }

    // Scenario 2: ordinary user message -> no name, no session_info.
    {
      const failures = [];
      const sessionDir = path.join(SESSIONS_ROOT, "s2-ordinary-user");
      const result = await withPi(sessionDir, async (rpc) => {
        const before = summarizeState(await rpc.getState());
        await rpc.promptAndWait("你好，这是一条普通用户消息，不包含任何 Orca 派单信息。");
        const afterFirst = summarizeState(await rpc.getState());
        await rpc.promptAndWait("再追问一句，确认后续普通消息也不会被自动命名。");
        const afterSecond = summarizeState(await rpc.getState());
        return { before, afterFirst, afterSecond };
      });
      const session = summarizeSessionFile(result.afterSecond.sessionFile);
      checkScenario(result.before.sessionName === null, "before should be unnamed", failures);
      checkScenario(
        result.afterFirst.sessionName === null,
        "ordinary first message should keep sessionName empty",
        failures,
      );
      checkScenario(
        result.afterSecond.sessionName === null,
        "ordinary second message should keep sessionName empty",
        failures,
      );
      checkScenario(
        session.sessionInfoCount === 0,
        `ordinary session should have no session_info entries, got ${JSON.stringify(session.sessionInfo)}`,
        failures,
      );
      checkScenario(session.underTestRoot, "session file must stay under .test-sessions", failures);
      report.scenarios.push({
        id: "s2-ordinary-user",
        title: "普通用户消息 → 不触发，sessionName 保持为空",
        ok: failures.length === 0,
        failures,
        before: result.before,
        afterFirst: result.afterFirst,
        afterSecond: result.afterSecond,
        sessionFileEntries: session,
        stderr: result.stderr.trim(),
        parseErrors: result.parseErrors,
      });
      report.failures.push(...failures.map((f) => `s2: ${f}`));
    }

    // Scenario 3a: session started with --name (existing name) + dispatch -> not overwritten.
    {
      const failures = [];
      const sessionDir = path.join(SESSIONS_ROOT, "s3a-existing-name-flag");
      const result = await withPi(
        sessionDir,
        { extraArgs: ["--name", EXISTING_NAME] },
        async (rpc) => {
          const before = summarizeState(await rpc.getState());
          await rpc.promptAndWait(ORCA_DISPATCH_PREAMBLE);
          const after = summarizeState(await rpc.getState());
          return { before, after };
        },
      );
      const session = summarizeSessionFile(result.after.sessionFile);
      checkScenario(
        result.before.sessionName === EXISTING_NAME,
        `precondition: --name should set sessionName to ${EXISTING_NAME}, got ${result.before.sessionName}`,
        failures,
      );
      checkScenario(
        result.after.sessionName === EXISTING_NAME,
        `existing name must not be overwritten, got ${JSON.stringify(result.after.sessionName)}`,
        failures,
      );
      checkScenario(
        session.sessionInfo.every((name) => name === EXISTING_NAME) &&
          !session.sessionInfo.includes(EXPECTED_S1_NAME),
        `no [orca] name should be written, got ${JSON.stringify(session.sessionInfo)}`,
        failures,
      );
      checkScenario(session.underTestRoot, "session file must stay under .test-sessions", failures);
      report.scenarios.push({
        id: "s3a-existing-name-flag",
        title: "已有 sessionName（--name 启动）再收派单消息 → 不覆盖原名",
        ok: failures.length === 0,
        failures,
        before: result.before,
        after: result.after,
        sessionFileEntries: session,
        stderr: result.stderr.trim(),
        parseErrors: result.parseErrors,
      });
      report.failures.push(...failures.map((f) => `s3a: ${f}`));
    }

    // Scenario 3b: user names the session mid-session via RPC, then dispatch arrives -> not overwritten.
    {
      const failures = [];
      const sessionDir = path.join(SESSIONS_ROOT, "s3b-existing-name-rpc");
      const result = await withPi(sessionDir, async (rpc) => {
        await rpc.promptAndWait("先发一条普通消息。");
        const setResp = await rpc.sendCommand({
          type: "set_session_name",
          name: EXISTING_NAME_2,
        });
        assert.equal(setResp.success, true);
        const before = summarizeState(await rpc.getState());
        await rpc.promptAndWait(ORCA_DISPATCH_PREAMBLE);
        const after = summarizeState(await rpc.getState());
        return { before, after };
      });
      const session = summarizeSessionFile(result.after.sessionFile);
      checkScenario(
        result.before.sessionName === EXISTING_NAME_2,
        `precondition: set_session_name should set name, got ${result.before.sessionName}`,
        failures,
      );
      checkScenario(
        result.after.sessionName === EXISTING_NAME_2,
        `existing name must not be overwritten, got ${JSON.stringify(result.after.sessionName)}`,
        failures,
      );
      checkScenario(
        JSON.stringify(session.sessionInfo) === JSON.stringify([EXISTING_NAME_2]),
        `session_info should stay [${EXISTING_NAME_2}], got ${JSON.stringify(session.sessionInfo)}`,
        failures,
      );
      checkScenario(session.underTestRoot, "session file must stay under .test-sessions", failures);
      report.scenarios.push({
        id: "s3b-existing-name-rpc",
        title: "会话中途已有 sessionName 再收派单消息 → 不覆盖原名",
        ok: failures.length === 0,
        failures,
        before: result.before,
        after: result.after,
        sessionFileEntries: session,
        stderr: result.stderr.trim(),
        parseErrors: result.parseErrors,
      });
      report.failures.push(...failures.map((f) => `s3b: ${f}`));
    }

    // Scenario 4: multi-turn same session -> names once, never rewrites.
    {
      const failures = [];
      const sessionDir = path.join(SESSIONS_ROOT, "s4-multi-turn");
      const result = await withPi(sessionDir, async (rpc) => {
        const before = summarizeState(await rpc.getState());
        await rpc.promptAndWait(ORCA_DISPATCH_PREAMBLE);
        const afterDispatch = summarizeState(await rpc.getState());
        await rpc.promptAndWait("继续完成第一步。");
        const afterFollowUp = summarizeState(await rpc.getState());
        await rpc.promptAndWait(ORCA_DISPATCH_PREAMBLE_2);
        const afterSecondDispatch = summarizeState(await rpc.getState());
        await rpc.promptAndWait("最后再补充一句普通说明。");
        const afterLast = summarizeState(await rpc.getState());
        return { before, afterDispatch, afterFollowUp, afterSecondDispatch, afterLast };
      });
      const session = summarizeSessionFile(result.afterLast.sessionFile);
      for (const [label, state] of [
        ["afterDispatch", result.afterDispatch],
        ["afterFollowUp", result.afterFollowUp],
        ["afterSecondDispatch", result.afterSecondDispatch],
        ["afterLast", result.afterLast],
      ]) {
        checkScenario(
          state.sessionName === EXPECTED_S1_NAME,
          `${label} sessionName should remain ${JSON.stringify(EXPECTED_S1_NAME)}, got ${JSON.stringify(state.sessionName)}`,
          failures,
        );
      }
      checkScenario(
        session.sessionInfoCount === 1 && session.sessionInfo[0] === EXPECTED_S1_NAME,
        `session_info should be written exactly once, got ${JSON.stringify(session.sessionInfo)}`,
        failures,
      );
      checkScenario(
        result.afterLast.messageCount >= 8,
        `expected multi-turn message count, got ${result.afterLast.messageCount}`,
        failures,
      );
      checkScenario(session.underTestRoot, "session file must stay under .test-sessions", failures);
      report.scenarios.push({
        id: "s4-multi-turn",
        title: "同一会话后续多轮消息（含第二条派单）→ 只命名一次、不覆写",
        ok: failures.length === 0,
        failures,
        before: result.before,
        afterDispatch: result.afterDispatch,
        afterFollowUp: result.afterFollowUp,
        afterSecondDispatch: result.afterSecondDispatch,
        afterLast: result.afterLast,
        sessionFileEntries: session,
        stderr: result.stderr.trim(),
        parseErrors: result.parseErrors,
      });
      report.failures.push(...failures.map((f) => `s4: ${f}`));
    }

    report.mockProvider.requestCount = mock.requests.length;
    report.mockProvider.requests = mock.requests;
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
    const globalSettingsHashAfter = fs.existsSync(GLOBAL_SETTINGS)
      ? sha256File(GLOBAL_SETTINGS)
      : null;
    report.globalSettings.hashAfter = globalSettingsHashAfter;
    report.globalSettings.unchanged = globalSettingsHashBefore === globalSettingsHashAfter;
    if (!report.globalSettings.unchanged) {
      report.failures.push("global ~/.pi/agent/settings.json hash changed!");
    }
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(TEST_ROOT, "e2e-report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  }

  console.log(`Pi version: ${report.piVersion}`);
  console.log(`Package dir: ${report.packageDir}`);
  console.log(`Isolated agent dir: ${report.isolatedAgentDir}`);
  console.log(`Install check: ${JSON.stringify(report.installCheck, null, 2)}`);
  console.log("");
  for (const scenario of report.scenarios) {
    console.log(`[${scenario.ok ? "PASS" : "FAIL"}] ${scenario.id}: ${scenario.title}`);
    console.log(
      `  sessionFile: ${scenario.sessionFileEntries?.relativeToTestRoot ?? "(n/a)"}`,
    );
    console.log(
      `  session_info: ${JSON.stringify(scenario.sessionFileEntries?.sessionInfo ?? [])}`,
    );
    console.log(
      `  entryTypes: ${(scenario.sessionFileEntries?.entryTypes ?? []).join(", ")}`,
    );
    if (scenario.before?.sessionName !== undefined) {
      console.log(`  before: ${JSON.stringify(scenario.before.sessionName)}`);
    }
    if (scenario.after?.sessionName !== undefined) {
      console.log(`  after: ${JSON.stringify(scenario.after.sessionName)}`);
    }
    if (scenario.afterSecond?.sessionName !== undefined) {
      console.log(`  afterSecond: ${JSON.stringify(scenario.afterSecond.sessionName)}`);
    }
    if (scenario.afterDispatch?.sessionName !== undefined) {
      console.log(
        `  afterDispatch/afterFollowUp/afterSecondDispatch/afterLast: ${[
          scenario.afterDispatch.sessionName,
          scenario.afterFollowUp.sessionName,
          scenario.afterSecondDispatch.sessionName,
          scenario.afterLast.sessionName,
        ]
          .map((v) => JSON.stringify(v))
          .join(" -> ")}`,
      );
    }
    if (scenario.failures.length > 0) {
      for (const failure of scenario.failures) console.log(`  failure: ${failure}`);
    }
  }
  console.log("");
  console.log(`Mock provider requests: ${report.mockProvider.requestCount}`);
  console.log(
    `Global settings unchanged: ${report.globalSettings.unchanged} (${report.globalSettings.hashBefore ?? "missing"} -> ${report.globalSettings.hashAfter ?? "missing"})`,
  );
  console.log(`Full report: ${path.join(TEST_ROOT, "e2e-report.json")}`);

  if (report.failures.length > 0 || report.scenarios.some((s) => !s.ok)) {
    console.error(`\nFAILED: ${report.failures.length} failure(s)`);
    process.exitCode = 1;
  } else {
    console.log("\nALL SCENARIOS PASSED");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
