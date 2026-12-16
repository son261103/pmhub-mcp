// Integration test for the built PM Hub server over stdio and loopback HTTP.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const dummyToken = "pmhub-stdio-test-token";
const entry = fileURLToPath(new URL("./dist/index.js", import.meta.url));
// Keep even a misrouted fetch on loopback, including redirects.
const loopbackOnly = `
  const origin = new URL(process.env.PMHUB_API_URL).origin;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin) throw new Error("Blocked non-mock HTTP request");
    return realFetch(input, { ...init, redirect: "error" });
  };
`;

function startStdio(cwd, apiUrl) {
  const child = spawn(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(loopbackOnly)}`, entry,
  ], {
    cwd,
    env: { PMHUB_API_URL: apiUrl, PMHUB_TOKEN: dummyToken },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let childError;
  const rememberError = (error) => { childError ??= error; };
  child.on("error", rememberError);
  child.stdin.on("error", rememberError);
  lines.on("error", rememberError);
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  let id = 0;

  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  async function rpc(method, params) {
    const requestId = ++id;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timed out waiting for ${method}`)), 5_000);
    const reply = once(lines, "line", { signal: controller.signal });
    const exited = closed.then(({ code, signal }) => {
      throw childError ?? new Error(`MCP server closed during ${method} (code ${code}, signal ${signal})`);
    });
    try {
      const response = Promise.race([reply, exited]);
      send({ id: requestId, method, params });
      const [line] = await response;
      const message = JSON.parse(line);
      assert.equal(message.jsonrpc, "2.0", method);
      assert.equal(message.id, requestId, method);
      assert.equal(message.error, undefined, JSON.stringify(message.error));
      return message.result;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async function close() {
    lines.close();
    child.stdin.end();
    const forceExit = setTimeout(() => child.kill("SIGKILL"), 1_000);
    try {
      await closed;
    } finally {
      clearTimeout(forceExit);
    }
  }

  return { rpc, send, close };
}

let expectedRequest;
let mockError;
const mock = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const expected = expectedRequest;
    expectedRequest = undefined;
    assert.ok(expected, `Unexpected HTTP request: ${req.method} ${req.url}`);
    assert.equal(req.method, expected.method ?? "GET", expected.name);
    assert.equal(url.pathname, `/api${expected.path}`, expected.name);
    assert.equal(req.headers.authorization, `Bearer ${dummyToken}`, expected.name);
    for (const [key, value] of Object.entries(expected.query ?? {})) {
      assert.deepEqual(url.searchParams.getAll(key), [String(value)], `${expected.name} query ${key}`);
    }
    for (const key of expected.absentQuery ?? []) {
      assert.equal(url.searchParams.has(key), false, `${expected.name} must omit query ${key}`);
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    assert.deepEqual(body ? JSON.parse(body) : undefined, expected.body, `${expected.name} request body`);
    res.writeHead(expected.status ?? 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(expected.reply));
  } catch (error) {
    mockError ??= error;
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Unexpected request to PM Hub test mock" }));
  }
});

const user = { id: "mock-user", name: "Mock User" };
const tasks = { data: [{ id: "parent-42" }], _count: { total: 1 } };
const taskId = tasks.data[0].id;
const subtask = { id: "child-17", title: "Review mock API" };
const documentId = "doc-31";
const template = { code: "DEFAULT", statuses: [{ id: "mock-ready" }] };
const categories = [{ id: "mock-prd", name: "PRD" }];
const search = "API & design";

const checks = [
  { name: "pmhub_me", path: "/auth/me", reply: { user }, output: user },
  { name: "pmhub_list_tasks", path: "/tasks", query: { onlyParents: true }, reply: tasks },
  {
    name: "pmhub_my_tasks", path: "/tasks/my-tasks",
    args: { filters: { departmentId: "mock-dept", memberId: "mock-member", search } },
    query: { myTasks: true, search }, absentQuery: ["departmentId", "memberId"], reply: tasks,
  },
  {
    name: "pmhub_task_board", path: "/tasks/board/kanban",
    args: { rootNodeId: "mock-root" }, query: { nodeId: "mock-root" },
    absentQuery: ["rootNodeId"], reply: { columns: [] },
  },
  { name: "pmhub_default_task_status_template", path: "/task-status-templates/default", reply: template },
  {
    name: "pmhub_create_subtask", method: "POST", path: `/tasks/${taskId}/subtasks`,
    args: { taskId, title: subtask.title }, body: { title: subtask.title, reporterId: user.id },
    status: 201, reply: subtask,
  },
  {
    name: "pmhub_update_subtask", method: "PATCH", path: `/tasks/${taskId}/subtasks/${subtask.id}`,
    args: { taskId, subtaskId: subtask.id, statusId: template.statuses[0].id },
    body: { statusId: template.statuses[0].id }, reply: { ...subtask, statusId: template.statuses[0].id },
  },
  {
    name: "pmhub_search_documents", path: "/documents", args: { search },
    query: { search }, absentQuery: ["query"], reply: { data: [{ id: documentId }] },
  },
  {
    name: "pmhub_document_types", path: "/documents/meta/config",
    reply: { categories, statuses: [{ id: "mock-draft" }] }, output: categories,
  },
  {
    name: "pmhub_list_documents", path: "/documents",
    args: { nodeId: "mock-node", type: "mock-prd" },
    query: { entityType: "NODE", entityId: "mock-node", documentKind: "mock-prd", sortBy: "updatedAt" },
    absentQuery: ["nodeId", "type"], reply: { data: [], meta: { total: 0 } },
  },
  {
    name: "pmhub_list_root_node_documents", path: "/documents/root-node/mock-root/all",
    args: { rootNodeId: "mock-root", page: 2 }, query: { scope: "all", page: 2, limit: 100 },
    reply: { data: [], meta: { total: 0 } },
  },
  {
    name: "pmhub_create_document", method: "POST", path: "/documents",
    args: { title: "  API spec  ", entityType: "TASK", entityId: taskId, documentKind: "mock-prd", externalUrl: "https://example.test/spec" },
    body: { title: "API spec", entityType: "TASK", entityId: taskId, documentKind: "mock-prd", externalUrl: "https://example.test/spec" },
    status: 201, reply: { id: documentId },
  },
  {
    name: "pmhub_update_document", method: "PATCH", path: `/documents/${documentId}`,
    args: { documentId, title: "Revised spec" }, body: { title: "Revised spec" }, reply: { id: documentId },
  },
  {
    name: "pmhub_node_types", path: "/nodes/meta/config",
    reply: { nodeTypes: ["PRODUCT", "FEATURE"] }, output: ["PRODUCT", "FEATURE"],
  },
  {
    name: "pmhub_add_node_parent", method: "POST", path: "/nodes/mock-node/parents",
    args: { nodeId: "mock-node", parentNodeId: "mock-parent" },
    body: { parentNodeId: "mock-parent" }, reply: { id: "mock-node" },
  },
  {
    name: "pmhub_link_document_task", method: "POST", path: `/documents/${documentId}/tasks/${taskId}`,
    args: { documentId, taskId }, status: 201, reply: { documentId, taskId },
  },
  {
    name: "pmhub_get_task", path: "/tasks/mock-unauthorized", args: { taskId: "mock-unauthorized" },
    status: 401, reply: { message: "Mock token expired" },
    errorText: /401.*Mock token expired/,
  },
  {
    name: "pmhub_get_task", path: "/tasks/mock-invalid", args: { taskId: "mock-invalid" },
    status: 400, reply: { message: ["Mock validation failed", "Task ID is invalid"] },
    errorText: /400.*Mock validation failed.*Task ID is invalid/,
  },
];

const cwd = await mkdtemp(join(tmpdir(), "pmhub-mcp-test-"));
let stdio;
try {
  const listening = once(mock, "listening");
  mock.listen(0, "127.0.0.1");
  await listening;
  stdio = startStdio(cwd, `http://127.0.0.1:${mock.address().port}/api`);

  const initialization = await stdio.rpc("initialize", {
    protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "pmhub-test", version: "1" },
  });
  assert.equal(initialization.serverInfo.name, "pmhub-mcp");
  stdio.send({ method: "notifications/initialized" });
  const { tools } = await stdio.rpc("tools/list", {});
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const name of new Set(["pmhub_create_task", ...checks.map((check) => check.name)])) {
    assert.ok(byName.has(name), `Missing advertised tool: ${name}`);
  }
  const myTasksProperties = byName.get("pmhub_my_tasks").inputSchema.properties;
  for (const key of ["departmentId", "memberId"]) {
    assert.equal(Object.hasOwn(myTasksProperties, key), false, `pmhub_my_tasks schema still exposes ${key}`);
  }

  for (const check of checks) {
    const { name, args = {}, output = check.reply, errorText } = check;
    expectedRequest = check;
    const result = await stdio.rpc("tools/call", { name, arguments: args });
    if (mockError) throw mockError;
    const [content] = result.content ?? [];
    assert.equal(expectedRequest, undefined, `${name} did not reach the HTTP mock: ${content?.text}`);
    assert.equal(content?.type, "text", `${name} text result`);
    if (errorText) {
      assert.equal(result.isError, true, `${name} must surface HTTP ${check.status} as a tool error`);
      assert.match(content.text, errorText, name);
    } else {
      assert.notEqual(result.isError, true, `${name}: ${content.text}`);
      assert.deepEqual(JSON.parse(content.text), output, name);
    }
  }
} finally {
  try {
    await stdio?.close();
  } finally {
    try {
      if (mock.listening) {
        const closed = once(mock, "close");
        mock.close();
        mock.closeAllConnections();
        await closed;
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
if (mockError) throw mockError;
console.log(`OK: ${checks.length} PM Hub stdio calls matched the local HTTP mock`);
