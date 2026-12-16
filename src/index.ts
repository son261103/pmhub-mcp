#!/usr/bin/env node
/**
 * pmhub-mcp: MCP server (stdio) for PM Hub — https://pmhub.onluyen.work
 *
 * Lets an agent create, list and check PM Hub tasks without the web UI,
 * using the same REST API the PM Hub frontend uses:
 *
 *   API base (default): https://pmhub.onluyen.work/api
 *   Auth:               Authorization: Bearer <token>
 *   Login (headless):   POST /api/auth/login {email, password} -> access_token
 *   Tasks:              GET /api/tasks, GET /api/tasks/my-tasks,
 *                       GET /api/tasks/<id>, POST /api/tasks,
 *                       PATCH /api/tasks/<id>, PATCH /api/tasks/<id>/status,
 *                       DELETE /api/tasks/<id>
 *
 * Auth is per user and comes ONLY from the environment of the MCP
 * process that the user's own agent starts — never from a tool argument,
 * so a password or token never lands in an agent transcript:
 *
 *   PMHUB_API_URL   (optional, default https://pmhub.onluyen.work/api)
 *   PMHUB_TOKEN     (a PM Hub access token for this user)
 *   PMHUB_EMAIL     (Edmicro work email, with PMHUB_PASSWORD, to log in
 *                    automatically when PMHUB_TOKEN is absent or expired)
 *   PMHUB_PASSWORD  (only together with PMHUB_EMAIL)
 *   PMHUB_TOKEN_FILE (optional: path to a file holding only the token)
 *
 * Priority: PMHUB_TOKEN (or its file) wins for the first call. A static
 * token is never refreshed by itself: if it expires (401) and
 * PMHUB_EMAIL/PMHUB_PASSWORD are also set, the server logs in with them
 * once and retries. With only email/password set, the server logs in on
 * first use and re-logs in once after a 401.
 *
 * Microsoft 365 OAuth is an interactive browser flow (PKCE, no refresh
 * endpoint in the PM Hub frontend), so it is intentionally not done
 * inside this headless server. A Microsoft user takes their PM Hub token
 * from a logged-in browser session (Local Storage: pmhub_auth_token)
 * and puts it in their own agent's MCP env, or uses the email login.
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const SERVER_VERSION = "0.3.0";
const DEFAULT_API_URL = "https://pmhub.onluyen.work/api";

function loadDotEnv(): void {
  // A `.env` in the working directory is a convenience for local runs.
  // Real environment variables always win, and nothing here is logged.
  try {
    const path = join(process.cwd(), ".env");
    if (!existsSync(path)) return;
    for (const line of readFileSync(path, "utf-8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const eq = trimmed.indexOf("=");
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (key && process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    // No .env is fine.
  }
}

loadDotEnv();

function apiBase(): string {
  return (process.env.PMHUB_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");
}

class ApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

type Json = Record<string, unknown> | unknown[] | string | number | boolean | null;

class PmHubClient {
  private token: string | null = null;
  private tokenFromLogin = false;
  private meCache: unknown = undefined;

  constructor() {
    const fromEnv = (process.env.PMHUB_TOKEN ?? "").trim();
    if (fromEnv) {
      this.token = fromEnv;
    } else if (process.env.PMHUB_TOKEN_FILE) {
      try {
        const t = readFileSync(process.env.PMHUB_TOKEN_FILE, "utf-8").trim();
        if (t) this.token = t;
      } catch {
        // Missing token file is reported as "not authenticated" below.
      }
    }
  }

  private get email(): string | null {
    return (process.env.PMHUB_EMAIL ?? "").trim() || null;
  }

  private get password(): string {
    return process.env.PMHUB_PASSWORD ?? "";
  }

  private async login(): Promise<string> {
    if (!this.email || !this.password) {
      throw new ApiError(
        "PM Hub is not authenticated. Set PMHUB_TOKEN, or PMHUB_EMAIL " +
          "together with PMHUB_PASSWORD, in the environment of the MCP " +
          "server process. No credential is accepted as a tool argument.",
      );
    }
    const data = await this.requestRaw("POST", "/auth/login", {
      email: this.email,
      password: this.password,
    }, false);
    const obj = (data ?? {}) as Record<string, unknown>;
    const nested = obj.data as Record<string, unknown> | undefined;
    const token = (obj.access_token ?? obj.token ?? nested?.access_token) as
      | string
      | undefined;
    if (!token) throw new ApiError("PM Hub login did not return an access_token.");
    this.token = token;
    this.tokenFromLogin = true;
    this.meCache = undefined;
    return token;
  }

  private async ensureToken(): Promise<string> {
    if (this.token) return this.token;
    return this.login();
  }

  private async requestRaw(
    method: string,
    path: string,
    body?: unknown,
    auth = true,
    params?: Record<string, unknown>,
  ): Promise<Json> {
    let url = apiBase() + path;
    if (params) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) qs.append(k, String(v));
      }
      const s = qs.toString();
      if (s) url += (url.includes("?") ? "&" : "?") + s;
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (auth) headers.Authorization = `Bearer ${await this.ensureToken()}`;
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let parsed: Json = text;
    try {
      parsed = text ? (JSON.parse(text) as Json) : null;
    } catch {
      // Keep the raw text.
    }
    if (!res.ok) {
      const message = asRecord(parsed)?.message;
      const msg = typeof message === "string" ? message
        : Array.isArray(message) && message.every((item) => typeof item === "string")
          ? message.join(". ")
          : res.statusText || `HTTP ${res.status}`;
      throw new ApiError(`PM Hub ${method} ${path} failed (${res.status}): ${msg}`, res.status);
    }
    return parsed;
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, unknown>,
  ): Promise<Json> {
    try {
      return await this.requestRaw(method, path, body, true, params);
    } catch (e) {
      if (
        e instanceof ApiError &&
        e.status === 401 &&
        (this.tokenFromLogin || (this.email && this.password))
      ) {
        // Expired token, whether from a login or a static token with
        // login credentials also set: log in once and retry.
        this.token = null;
        this.meCache = undefined;
        await this.login();
        return this.requestRaw(method, path, body, true, params);
      }
      throw e;
    }
  }

  async me(refresh = false): Promise<unknown> {
    if (refresh || this.meCache === undefined) {
      const data = await this.request("GET", "/auth/me");
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const obj = data as Record<string, unknown>;
        this.meCache = obj.user ?? obj.data ?? data;
      } else {
        this.meCache = data;
      }
    }
    return this.meCache;
  }

  async updateMyProfile(name: string): Promise<Json> {
    const result = await this.request("PATCH", "/auth/me", { name });
    this.meCache = undefined;
    return result;
  }

  async myUserId(): Promise<string | undefined> {
    const user = await this.me();
    if (user && typeof user === "object" && !Array.isArray(user)) {
      const id = (user as Record<string, unknown>).id;
      return typeof id === "string" ? id : undefined;
    }
    return undefined;
  }

}

const client = new PmHubClient();

function toIsoDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v) return undefined;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v);
  if (m) return `${m[3]}-${m[2]}-${m[1]}T00:00:00.000Z`;
  return v;
}

function clean<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function segment(id: string): string {
  if (!id.trim() || id === "." || id === "..") throw new ApiError("Invalid PM Hub ID.");
  return encodeURIComponent(id);
}

const pageShape = {
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().default(50),
};
const sortOrder = z.enum(["asc", "desc"]);
const extraQuery = z.record(z.string(), z.unknown()).optional()
  .describe("Extra query parameters accepted by PM Hub.");
const extraFields = z.record(z.string(), z.unknown()).optional()
  .describe("Extra fields accepted by PM Hub.");

function withFilters<T extends { filters?: Record<string, unknown> }>(args: T): Record<string, unknown> {
  const { filters, ...query } = args;
  return { ...query, ...filters };
}

function patchFields<T extends Record<string, unknown>>(args: T, tool: string): Record<string, unknown> {
  const { fields, ...changes } = args;
  const body = { ...asRecord(fields), ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) };
  if (Object.keys(body).length === 0) throw new ApiError(`${tool} needs at least one field to change.`);
  return body;
}

const taskScope = {
  nodeId: z.string().optional().describe("Scope tasks to one node."),
  rootNodeId: z.string().optional().describe("Scope tasks to a whole node tree."),
  search: z.string().optional(),
  status: z.string().optional(),
  statusId: z.string().optional(),
  priority: z.string().optional(),
  taskType: z.string().optional(),
  milestoneId: z.string().optional().describe('Use "none" to find tasks without a milestone.'),
  assigneeId: z.string().optional(),
  onlyParents: z.boolean().default(true),
  ...pageShape,
  sortBy: z.string().default("createdAt"),
  sortOrder: sortOrder.default("desc"),
  filters: extraQuery,
};

function textResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function errorResult(e: unknown) {
  return {
    content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
    isError: true,
  };
}

async function run<T>(fn: () => Promise<T>) {
  try {
    return textResult(await fn());
  } catch (e) {
    return errorResult(e);
  }
}

const server = new McpServer(
  { name: "pmhub-mcp", version: SERVER_VERSION },
  { capabilities: { tools: {} } },
);

server.tool("pmhub_me",
  "Return the currently authenticated PM Hub user (GET /auth/me). Use this to confirm auth works and to learn the caller's user id before creating a task.",
  {}, async () => run(() => client.me(true)));

server.tool("pmhub_update_my_profile",
  "Update the authenticated user's display name (PATCH /auth/me).",
  { name: z.string().trim().min(1) },
  async ({ name }) => run(() => client.updateMyProfile(name)));

server.tool("pmhub_list_tasks",
  "List PM Hub tasks (GET /tasks). The API returns tasks in `data`, count breakdowns in `_count`, and the total in `meta.total` when present. By default only top-level tasks are requested.",
  { ...taskScope, departmentId: z.string().optional(), memberId: z.string().optional() },
  async (args) => run(() => client.request("GET", "/tasks", undefined, withFilters(args))));

server.tool("pmhub_my_tasks",
  "List tasks assigned to the authenticated user (GET /tasks/my-tasks). Department and member filters do not apply to this view.",
  taskScope, async (args) => run(() => {
    const { departmentId, memberId, ...query } = withFilters(args);
    return client.request("GET", "/tasks/my-tasks", undefined, { ...query, myTasks: true });
  }));

server.tool("pmhub_task_board",
  "Get the task Kanban board (GET /tasks/board/kanban). Use pmhub_task_status_templates to look up a workflow template code.",
  {
    nodeId: z.string().optional(), rootNodeId: z.string().optional(), departmentId: z.string().optional(),
    templateCode: z.string().optional(), search: z.string().optional(), assigneeId: z.string().optional(),
    priority: z.string().optional(), taskType: z.string().optional(),
  },
  async ({ nodeId, rootNodeId, ...query }) => run(() =>
    client.request("GET", "/tasks/board/kanban", undefined, { ...query, nodeId: nodeId || rootNodeId })));

server.tool("pmhub_list_subtasks",
  "List the subtasks of a parent task. Returns the API response (an array or a paginated object).",
  { taskId: z.string(), ...pageShape, sortBy: z.string().default("createdAt"), sortOrder: sortOrder.default("asc") },
  async ({ taskId, ...query }) => run(() => client.request("GET", `/tasks/${segment(taskId)}/subtasks`, undefined, query)));

const subtaskFields = {
  description: z.string().optional(), statusId: z.string().optional(), priority: z.string().optional(),
  dueDate: z.string().optional(), assigneeId: z.string().nullable().optional(),
  members: z.array(z.object({ userId: z.string(), role: z.literal("COLLABORATOR") })).optional(),
};

server.tool("pmhub_create_subtask",
  "Create a subtask. Look up the parent task and any status or assignee IDs first, then verify the result with pmhub_get_task.",
  { taskId: z.string(), title: z.string().trim().min(1), ...subtaskFields },
  async ({ taskId, dueDate, ...body }) => run(async () => {
    const reporterId = await client.myUserId();
    return client.request("POST", `/tasks/${segment(taskId)}/subtasks`, { ...body, reporterId, dueDate: toIsoDate(dueDate) });
  }));

server.tool("pmhub_update_subtask",
  "Update a subtask, including its statusId. Verify the result with pmhub_get_task.",
  { taskId: z.string(), subtaskId: z.string(), title: z.string().trim().min(1).optional(), ...subtaskFields, fields: extraFields },
  async ({ taskId, subtaskId, dueDate, ...changes }) => run(() => client.request("PATCH",
    `/tasks/${segment(taskId)}/subtasks/${segment(subtaskId)}`,
    patchFields({ ...changes, dueDate: toIsoDate(dueDate) }, "pmhub_update_subtask"))));

server.tool("pmhub_delete_subtask",
  "Delete a subtask. Call only when the user explicitly requested deletion and has been told the subtask ID.",
  { taskId: z.string(), subtaskId: z.string() },
  async ({ taskId, subtaskId }) => run(() => client.request("DELETE", `/tasks/${segment(taskId)}/subtasks/${segment(subtaskId)}`)));

server.tool("pmhub_get_task",
  "Get one task by id (GET /tasks/<id>).",
  { taskId: z.string() },
  async (args) => run(() => client.request("GET", `/tasks/${segment(args.taskId)}`)));

server.tool("pmhub_create_task",
  "Create a PM Hub task (POST /tasks), the way the frontend does. nodeId and title are required. When assigneeId is omitted it defaults to the authenticated user, matching the frontend. dueDate accepts ISO or dd/MM/yyyy. branch is stored as metadata.git.branch.",
  {
    nodeId: z.string(),
    title: z.string().trim().min(1),
    description: z.string().optional(),
    departmentId: z.string().optional(),
    milestoneId: z.string().optional(),
    status: z.string().optional().describe("Initial status, using the workflow value accepted by POST /tasks."),
    priority: z.string().optional(),
    taskType: z.string().optional(),
    assigneeId: z.string().optional().describe("Main assignee user id. Defaults to the caller."),
    assigneeIds: z.array(z.string()).optional()
      .describe("All assignees; the first is the main assignee, the rest become COLLABORATOR members."),
    dueDate: z.string().optional(),
    branch: z.string().optional().describe("Git branch, stored as metadata.git.branch."),
    reporterId: z.string().optional().describe("Defaults to the caller."),
  },
  async (args) => run(async () => {
    const meId = await client.myUserId();
    let mainAssignee: string | undefined;
    let members: Array<{ userId: string; role: string }> | undefined;
    if (args.assigneeIds?.length) {
      mainAssignee = args.assigneeIds[0];
      members = args.assigneeIds.slice(1).map((userId) => ({ userId, role: "COLLABORATOR" }));
    } else {
      mainAssignee = args.assigneeId ?? meId;
    }
    const body = clean({
      reporterId: args.reporterId ?? meId,
      assigneeId: mainAssignee,
      members: members?.length ? members : undefined,
      nodeId: args.nodeId,
      departmentId: args.departmentId,
      milestoneId: args.milestoneId,
      title: args.title,
      description: args.description,
      status: args.status,
      priority: args.priority,
      taskType: args.taskType,
      dueDate: toIsoDate(args.dueDate),
      metadata: args.branch ? { git: { branch: args.branch } } : undefined,
    });
    return client.request("POST", "/tasks", body);
  }));

server.tool("pmhub_update_task",
  "Update a task (PATCH /tasks/<id>). Give the fields to change; `fields` is passed through as-is for anything not listed explicitly.",
  {
    taskId: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    status: z.string().optional(),
    priority: z.string().optional(),
    taskType: z.string().optional(),
    nodeId: z.string().optional(),
    departmentId: z.string().nullable().optional(),
    milestoneId: z.string().nullable().optional(),
    assigneeId: z.string().nullable().optional(),
    dueDate: z.string().optional(),
    branch: z.string().optional(),
    fields: extraFields
      .describe("Extra fields to PATCH, merged in last."),
  },
  async (args) => run(async () => {
    const { fields, ...body } = args;
    const changes = patchFields({
      title: body.title,
      description: body.description,
      status: body.status,
      priority: body.priority,
      taskType: body.taskType,
      nodeId: body.nodeId,
      dueDate: toIsoDate(body.dueDate),
      metadata: body.branch ? { git: { branch: body.branch } } : undefined,
      departmentId: body.departmentId,
      milestoneId: body.milestoneId,
      assigneeId: body.assigneeId,
      ...fields,
    }, "pmhub_update_task");
    return client.request("PATCH", `/tasks/${segment(args.taskId)}`, changes);
  }));

server.tool("pmhub_update_task_status",
  "Move a task to another status (PATCH /tasks/<id>/status with statusId). Look up valid status ids first with pmhub_task_status_templates or pmhub_node_statuses.",
  { taskId: z.string(), statusId: z.string() },
  async (args) => run(() => client.request("PATCH", `/tasks/${segment(args.taskId)}/status`, { statusId: args.statusId })));

server.tool("pmhub_delete_task",
  "Delete a task (DELETE /tasks/<id>).",
  { taskId: z.string() },
  async (args) => run(() => client.request("DELETE", `/tasks/${segment(args.taskId)}`)));

server.tool("pmhub_task_status_templates",
  "List task status templates (GET /task-status-templates). Use this to find valid status ids before creating or moving a task.",
  {}, async () => run(() => client.request("GET", "/task-status-templates")));

server.tool("pmhub_default_task_status_template",
  "Get the default task workflow (GET /task-status-templates/default).",
  {}, async () => run(() => client.request("GET", "/task-status-templates/default")));

server.tool("pmhub_node_statuses",
  "List the statuses available for one node (GET /nodes/<id>/statuses).",
  { nodeId: z.string() },
  async (args) => run(() => client.request("GET", `/nodes/${segment(args.nodeId)}/statuses`)));

server.tool("pmhub_task_meta_config",
  "Return the task metadata config (GET /tasks/meta/config): priorities, task types and other allowed values.",
  {}, async () => run(() => client.request("GET", "/tasks/meta/config")));

server.tool("pmhub_list_nodes",
  "List product/node entries (GET /nodes). Use isRoot=true to list products or search to find a node ID.",
  {
    ...pageShape,
    isRoot: z.boolean().optional(), search: z.string().optional(), type: z.string().optional(),
    nodeType: z.string().optional(), departmentId: z.string().optional(), memberId: z.string().optional(),
    ownerId: z.string().optional(), sortBy: z.string().optional(), sortOrder: sortOrder.optional(), filters: extraQuery,
  },
  async (args) => run(() => client.request("GET", "/nodes", undefined, withFilters(args))));

server.tool("pmhub_get_node_tree",
  "Get the tree under one node (GET /nodes/<id>/tree).",
  { nodeId: z.string() },
  async (args) => run(() => client.request("GET", `/nodes/${segment(args.nodeId)}/tree`)));

server.tool("pmhub_list_departments",
  "List departments (GET /departments). Use this to find a department before listing its members.",
  { search: z.string().optional(), sortBy: z.string().optional(), sortOrder: sortOrder.optional() },
  async (query) => run(() => client.request("GET", "/departments", undefined, query)));

server.tool("pmhub_department_members",
  "List members of one department (GET /departments/<id>/members). Use this to find a user id to assign a task to.",
  {
    departmentId: z.string(),
    search: z.string().optional(), status: z.string().optional(), jobRole: z.string().optional(),
    page: pageShape.page.unwrap().optional(), limit: pageShape.limit.unwrap().optional(),
  },
  async ({ departmentId, ...query }) => run(() => client.request("GET", `/departments/${segment(departmentId)}/members`, undefined, query)));

const tableShape = {
  ...pageShape,
  search: z.string().optional(),
  filters: extraQuery,
};

server.tool("pmhub_list_users",
  "List PM Hub users (GET /users).",
  tableShape,
  async (args) => run(() => client.request("GET", "/users", undefined, withFilters(args))));

server.tool("pmhub_get_user",
  "Get one user by ID. Pass userId 'me' to get the authenticated profile from /auth/me.",
  { userId: z.string() },
  async ({ userId }) => run(() => userId === "me" ? client.me() : client.request("GET", `/users/${segment(userId)}`)));

server.tool("pmhub_list_permission_groups",
  "List available permission groups (GET /permission-groups).",
  {}, async () => run(() => client.request("GET", "/permission-groups")));

server.tool("pmhub_update_user",
  "Update an existing user. PM Hub enforces access to user administration.",
  {
    userId: z.string(), name: z.string().optional(), initials: z.string().optional(), email: z.email().optional(),
    title: z.string().optional(), jobRole: z.string().optional(),
    status: z.enum(["ACTIVE", "INVITED", "AWAY", "INACTIVE"]).optional(),
    departmentId: z.string().nullable().optional(), permissionGroupId: z.string().nullable().optional(),
  },
  async ({ userId, ...changes }) => run(() => client.request("PATCH", `/users/${segment(userId)}`, patchFields(changes, "pmhub_update_user"))));

server.tool("pmhub_delete_user",
  "Delete a user. Call only for an explicitly requested deletion and after telling the user which ID will be deleted.",
  { userId: z.string() },
  async ({ userId }) => run(() => client.request("DELETE", `/users/${segment(userId)}`)));

server.tool("pmhub_get_node",
  "Get one node/product-tree entry by id (GET /nodes/<id>).",
  { nodeId: z.string() },
  async (args) => run(() => client.request("GET", `/nodes/${segment(args.nodeId)}`)));

server.tool("pmhub_node_meta_config",
  "Get the node catalog, including nodeTypes, groups, statuses, roles and productTypes.",
  {}, async () => run(() => client.request("GET", "/nodes/meta/config")));

server.tool("pmhub_node_types",
  "List node types from GET /nodes/meta/config.",
  {}, async () => run(async () => {
    const config = asRecord(await client.request("GET", "/nodes/meta/config"));
    if (!Array.isArray(config?.nodeTypes)) throw new ApiError("PM Hub node meta config did not return a nodeTypes array.");
    return config.nodeTypes;
  }));

const nodeFields = {
  code: z.string().trim().min(1),
  name: z.string().trim().min(1),
  nodeType: z.string().min(1),
  type: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  ownerId: z.string().optional(),
  departmentIds: z.array(z.string()).optional(),
};
const nodeMember = {
  userId: z.string(),
  role: z.string().min(1),
  inheritToChildren: z.boolean().optional(),
};
const nodeIdShape = { nodeId: z.string() };

server.tool("pmhub_create_node",
  "Create a product (isRoot=true) or a child node (isRoot=false with parentIds). Look up node types in pmhub_node_meta_config.",
  {
    ...nodeFields, isRoot: z.boolean(), parentIds: z.array(z.string()).optional(),
    status: z.string().optional(), syncOutlineCollection: z.boolean().optional(),
    members: z.array(z.object(nodeMember)).optional(),
  },
  async (body) => run(() => {
    if (!body.isRoot && !body.parentIds?.length) throw new ApiError("pmhub_create_node needs parentIds for a child node.");
    return client.request("POST", "/nodes", body);
  }));

server.tool("pmhub_update_node",
  "Update a node's fields (PATCH /nodes/<id>). Use pmhub_update_node_status to move its status.",
  { ...nodeIdShape, ...z.object(nodeFields).partial().shape, fields: extraFields },
  async ({ nodeId, ...changes }) => run(() => client.request("PATCH", `/nodes/${segment(nodeId)}`, patchFields(changes, "pmhub_update_node"))));

server.tool("pmhub_update_node_status",
  "Update the node's own status using pmhub_node_meta_config. This is separate from task workflow statuses.",
  { ...nodeIdShape, status: z.string().min(1) },
  async ({ nodeId, status }) => run(() => client.request("PATCH", `/nodes/${segment(nodeId)}/status`, { status })));

server.tool("pmhub_delete_node",
  "Delete a node. Call only for an explicitly requested deletion and after telling the user which ID will be deleted.",
  nodeIdShape, async ({ nodeId }) => run(() => client.request("DELETE", `/nodes/${segment(nodeId)}`)));

server.tool("pmhub_list_node_members",
  "List a node's members and their roles.",
  nodeIdShape, async ({ nodeId }) => run(() => client.request("GET", `/nodes/${segment(nodeId)}/members`)));

server.tool("pmhub_add_node_member",
  "Add a member to a node with a role from pmhub_node_meta_config.",
  { ...nodeIdShape, ...nodeMember },
  async ({ nodeId, ...body }) => run(() => client.request("POST", `/nodes/${segment(nodeId)}/members`, body)));

server.tool("pmhub_remove_node_member",
  "Remove a member from a node.",
  { ...nodeIdShape, userId: z.string() },
  async ({ nodeId, userId }) => run(() => client.request("DELETE", `/nodes/${segment(nodeId)}/members/${segment(userId)}`)));

const nodeParent = { ...nodeIdShape, parentNodeId: z.string() };
server.tool("pmhub_add_node_parent",
  "Add an existing node as a parent of the given node.", nodeParent,
  async ({ nodeId, parentNodeId }) => run(() => client.request("POST", `/nodes/${segment(nodeId)}/parents`, { parentNodeId })));

server.tool("pmhub_remove_node_parent",
  "Remove one parent relationship without deleting either node.", nodeParent,
  async ({ nodeId, parentNodeId }) => run(() => client.request("DELETE", `/nodes/${segment(nodeId)}/parents/${segment(parentNodeId)}`)));

server.tool("pmhub_get_department",
  "Find a department by its exact ID in GET /departments.",
  { departmentId: z.string() },
  async ({ departmentId }) => run(async () => {
    const response = await client.request("GET", "/departments");
    const departments = Array.isArray(response) ? response : asRecord(response)?.data;
    if (!Array.isArray(departments)) throw new ApiError("PM Hub did not return a department list.");
    const department = departments.find((item) => asRecord(item)?.id === departmentId);
    if (!department) throw new ApiError(`Department ${departmentId} not found in GET /departments.`);
    return department;
  }));

server.tool("pmhub_set_department_lead",
  "Assign a department lead. Pass null to clear the lead.",
  { departmentId: z.string(), leadId: z.string().nullable() },
  async ({ departmentId, leadId }) => run(() => client.request("PATCH", `/departments/${segment(departmentId)}`, { leadId })));

const documentFilters = {
  ...tableShape,
  rootNodeId: z.string().optional(),
  entityType: z.enum(["NODE", "TASK"]).optional(),
  entityId: z.string().optional(),
  documentKind: z.string().optional(),
  createdBy: z.string().optional(),
  fromDate: z.iso.date().optional(),
  toDate: z.iso.date().optional(),
  sortBy: z.string().default("updatedAt"),
  sortOrder: sortOrder.default("desc"),
  nodeId: z.string().optional().describe("Compatibility alias for entityType=NODE and entityId."),
  type: z.string().optional().describe("Compatibility alias for documentKind."),
  folderId: z.string().optional().describe("Legacy folder filter. Use rootNodeId or entityId instead."),
};

type DocumentQuery = z.output<z.ZodObject<typeof documentFilters>>;

function documentParams({ nodeId, type, entityId, entityType, documentKind, folderId, ...args }: DocumentQuery) {
  if (folderId) throw new ApiError("The current document list uses rootNodeId or entityType/entityId instead of folderId.");
  return withFilters({
    ...args,
    entityType: entityType ?? (nodeId ? "NODE" : undefined),
    entityId: entityId ?? nodeId,
    documentKind: documentKind ?? type,
  });
}

server.tool("pmhub_list_documents",
  "List documents (GET /documents). Filter by rootNodeId or entityType/entityId, documentKind, creator, date range or search. Returns data and pagination metadata.",
  documentFilters, async (args) => run(() => client.request("GET", "/documents", undefined, documentParams(args))));

server.tool("pmhub_list_root_node_documents",
  "List documents across a root node (GET /documents/root-node/<rootNodeId>/all). Returns one page.",
  { rootNodeId: z.string(), ...pageShape, limit: pageShape.limit.default(100), sortBy: z.string().default("updatedAt"), sortOrder: sortOrder.default("desc") },
  async ({ rootNodeId, ...query }) => run(() => client.request("GET", `/documents/root-node/${segment(rootNodeId)}/all`, undefined, { ...query, scope: "all" })));

server.tool("pmhub_document_meta_config",
  "Get the document catalog, including categories, providers and statuses (GET /documents/meta/config).",
  {}, async () => run(() => client.request("GET", "/documents/meta/config")));

server.tool("pmhub_document_types",
  "List document categories from GET /documents/meta/config. Use the category key as documentKind.",
  {}, async () => run(async () => {
    const config = asRecord(await client.request("GET", "/documents/meta/config"));
    if (!Array.isArray(config?.categories)) throw new ApiError("PM Hub document meta config did not return a categories array.");
    return config.categories;
  }));

server.tool("pmhub_search_documents",
  "Search documents using the search parameter on GET /documents. The legacy input `query` is an alias for `search`.",
  { ...documentFilters, query: z.string().optional() },
  async ({ query, search, ...args }) => run(() => {
    const term = (search ?? query)?.trim();
    if (!term) throw new ApiError("pmhub_search_documents needs a search term.");
    return client.request("GET", "/documents", undefined, { ...documentParams({ ...args, search: term }), search: term });
  }));

function documentPath(documentId: string) {
  return `/documents/${segment(documentId)}`;
}

server.tool("pmhub_get_document",
  "Get one document by id, including its externalUrl and members when present.",
  { documentId: z.string() },
  async ({ documentId }) => run(() => client.request("GET", documentPath(documentId))));

server.tool("pmhub_download_document",
  "Return the external link from the document record. This tool does not transfer binary files.",
  { documentId: z.string() },
  async ({ documentId }) => run(async () => {
    const document = asRecord(await client.request("GET", documentPath(documentId)));
    const externalUrl = document?.externalUrl;
    if (typeof externalUrl !== "string" || !externalUrl.trim()) {
      throw new ApiError("PM Hub did not return an externalUrl for this document.");
    }
    return { documentId, externalUrl, downloadUrl: externalUrl };
  }));

const documentFields = {
  title: z.string().trim().min(1),
  entityType: z.enum(["NODE", "TASK"]),
  entityId: z.string().trim().min(1),
  documentKind: z.string().trim().min(1),
  description: z.string().optional(),
  status: z.string().optional(),
  externalUrl: z.url({ protocol: /^https?$/ }).optional(),
};

server.tool("pmhub_create_document",
  "Create a document record (POST /documents) for a node or task. Use pmhub_document_meta_config for category and provider values.",
  {
    ...documentFields,
    categoryLabel: z.string().optional(),
    provider: z.string().optional(),
    members: z.array(z.object({ userId: z.string(), role: z.literal("COLLABORATOR") })).optional(),
    fields: extraFields,
  },
  async ({ fields, ...body }) => run(() => client.request("POST", "/documents", { ...fields, ...body })));

server.tool("pmhub_update_document",
  "Update a document (PATCH /documents/<id>). Specify only the fields to change.",
  {
    documentId: z.string(),
    title: documentFields.title.optional(), entityType: documentFields.entityType.optional(),
    entityId: documentFields.entityId.optional(), documentKind: documentFields.documentKind.optional(),
    description: z.string().nullable().optional(), status: documentFields.status, externalUrl: documentFields.externalUrl.nullable(),
    fields: extraFields,
  },
  async ({ documentId, ...changes }) => run(() => client.request("PATCH", documentPath(documentId), patchFields(changes, "pmhub_update_document"))));

server.tool("pmhub_update_document_status",
  "Change the document status using a value from pmhub_document_meta_config.",
  { documentId: z.string(), status: z.string().min(1) },
  async ({ documentId, status }) => run(() => client.request("PATCH", `${documentPath(documentId)}/status`, { status })));

server.tool("pmhub_delete_document",
  "Delete a document (DELETE /documents/<id>). Call only for an explicitly requested deletion.",
  { documentId: z.string() },
  async ({ documentId }) => run(() => client.request("DELETE", documentPath(documentId))));

server.tool("pmhub_list_document_versions",
  "List a document's version history (GET /documents/<id>/versions).",
  { documentId: z.string() },
  async ({ documentId }) => run(() => client.request("GET", `${documentPath(documentId)}/versions`)));

const documentTask = { documentId: z.string(), taskId: z.string() };
server.tool("pmhub_link_document_task",
  "Link an existing document to a task.", documentTask,
  async ({ documentId, taskId }) => run(() => client.request("POST", `${documentPath(documentId)}/tasks/${segment(taskId)}`)));

server.tool("pmhub_unlink_document_task",
  "Remove the link between a document and a task.", documentTask,
  async ({ documentId, taskId }) => run(() => client.request("DELETE", `${documentPath(documentId)}/tasks/${segment(taskId)}`)));

const documentMember = { documentId: z.string(), userId: z.string() };
server.tool("pmhub_update_document_member",
  "Set the role of a document member. The frontend uses ASSIGNEE to add an assignee.",
  { ...documentMember, role: z.string().default("ASSIGNEE") },
  async ({ documentId, userId, role }) => run(() => client.request("PATCH", `${documentPath(documentId)}/members/${segment(userId)}`, { role })));

server.tool("pmhub_remove_document_member",
  "Remove a member from a document.", documentMember,
  async ({ documentId, userId }) => run(() => client.request("DELETE", `${documentPath(documentId)}/members/${segment(userId)}`)));

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
