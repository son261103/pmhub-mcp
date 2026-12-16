#!/usr/bin/env python3
"""PM Hub MCP server (stdio, Python standard library only).

Plugs an agent into https://pmhub.onluyen.work without the web UI, using
the same REST API the PM Hub frontend uses:

  API base (default): https://pmhub.onluyen.work/api
  Auth:               Authorization: Bearer <token>
  Login (headless):   POST /api/auth/login {email, password} -> access_token
  Tasks:              GET /api/tasks, GET /api/tasks/my-tasks,
                      GET /api/tasks/<id>, POST /api/tasks,
                      PATCH /api/tasks/<id>, PATCH /api/tasks/<id>/status,
                      DELETE /api/tasks/<id>
  Lookups:            GET /api/tasks/meta/config,
                      GET /api/task-status-templates,
                      GET /api/nodes/<id>/statuses,
                      GET /api/nodes, GET /api/nodes/<id>/tree,
                      GET /api/departments, GET /api/departments/<id>/members

Auth is taken ONLY from the environment, never from a tool argument, so a
password or token never lands in an agent transcript or tool call log:

  PMHUB_API_URL   (optional, default https://pmhub.onluyen.work/api)
  PMHUB_TOKEN     (optional: a PM Hub access token, e.g. copied from a
                   logged-in browser session's pmhub_auth_token)
  PMHUB_EMAIL     (optional: Edmicro work email, used with PMHUB_PASSWORD
                   to log in automatically when PMHUB_TOKEN is absent)
  PMHUB_PASSWORD  (optional: only together with PMHUB_EMAIL)

Priority: PMHUB_TOKEN wins for the first call. A static token is never
refreshed by itself: if it expires (401) and PMHUB_EMAIL/PMHUB_PASSWORD
are also set, the server falls back to logging in with them once and
retries. With only PMHUB_EMAIL/PMHUB_PASSWORD set, the server logs in
on first use and re-logs in once after a 401, so a fresh token is
obtained automatically for every new MCP process.
Microsoft 365 OAuth is intentionally NOT supported here: it is an
interactive browser flow and cannot run headlessly inside an MCP server.

Protocol: MCP over stdio as newline-delimited JSON-RPC. No dependencies.
Run:  python3 server.py
Check: echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 server.py
"""

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

SERVER_NAME = "pmhub-mcp"
SERVER_VERSION = "0.1.0"
DEFAULT_API_URL = "https://pmhub.onluyen.work/api"


def _load_dotenv():
    """Load a `.env` file next to this script, without overriding real env.

    This lets a plain `python3 server.py` run pick up PMHUB_TOKEN or
    PMHUB_EMAIL/PMHUB_PASSWORD from the same folder. Values are never
    printed or logged.
    """
    try:
        dotenv = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
        with open(dotenv, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip().strip('"').strip("'")
                if key and key not in os.environ:
                    os.environ[key] = value
    except OSError:
        pass


_load_dotenv()


def api_base():
    return os.environ.get("PMHUB_API_URL", DEFAULT_API_URL).rstrip("/")


class ApiError(Exception):
    def __init__(self, message, status=None, body=None):
        super().__init__(message)
        self.status = status
        self.body = body


class PmHubClient:
    def __init__(self):
        self.token = (os.environ.get("PMHUB_TOKEN") or "").strip() or None
        self.token_from_login = False
        self.email = (os.environ.get("PMHUB_EMAIL") or "").strip() or None
        self.password = os.environ.get("PMHUB_PASSWORD") or ""
        self._me = None

    def _login(self):
        if not self.email or not self.password:
            raise ApiError(
                "PM Hub is not authenticated. Set PMHUB_TOKEN, or "
                "PMHUB_EMAIL together with PMHUB_PASSWORD, in the "
                "environment of the MCP server process. No credential "
                "is accepted as a tool argument."
            )
        data = self._request_raw(
            "POST", "/auth/login",
            {"email": self.email, "password": self.password},
            auth=False,
        )
        token = None
        if isinstance(data, dict):
            token = (
                data.get("access_token")
                or data.get("token")
                or (data.get("data") or {}).get("access_token")
                if isinstance(data.get("data"), dict)
                else None
            )
        if not token:
            raise ApiError("PM Hub login did not return an access_token.")
        self.token = token
        self.token_from_login = True
        self._me = None
        return token

    def _ensure_token(self):
        if self.token:
            return self.token
        return self._login()

    def _request_raw(self, method, path, body=None, params=None, auth=True):
        url = api_base() + path
        if params:
            qs = urllib.parse.urlencode(
                {k: v for k, v in params.items() if v is not None}, doseq=True
            )
            if qs:
                url += ("&" if "?" in url else "?") + qs
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if auth:
            headers["Authorization"] = "Bearer " + self._ensure_token()
        payload = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=payload, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            try:
                parsed = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                parsed = {"message": raw}
            msg = parsed.get("message") if isinstance(parsed, dict) else raw
            raise ApiError(f"PM Hub {method} {path} failed ({e.code}): {msg}",
                           status=e.code, body=parsed)
        if not raw:
            return None
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return {"text": raw}

    def request(self, method, path, body=None, params=None):
        try:
            return self._request_raw(method, path, body, params)
        except ApiError as e:
            if e.status == 401 and (self.token_from_login
                                    or (self.email and self.password)):
                # Token expired, whether it came from a login or was a
                # static PMHUB_TOKEN with login credentials also set:
                # log in once and retry. A second 401 is raised as-is.
                self.token = None
                self._me = None
                self._login()
                return self._request_raw(method, path, body, params)
            raise

    def me(self):
        if self._me is None:
            data = self.request("GET", "/auth/me")
            if isinstance(data, dict):
                self._me = data.get("user") or data.get("data") or data
            else:
                self._me = data
        return self._me

    def my_user_id(self):
        user = self.me()
        if isinstance(user, dict):
            return user.get("id")
        return None


def to_iso_date(value):
    """Accept an ISO date/datetime, or dd/MM/yyyy as the frontend uses."""
    if value is None:
        return None
    value = str(value).strip()
    if not value:
        return None
    for fmt in ("%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(value, fmt).isoformat()
        except ValueError:
            pass
    try:
        return datetime.strptime(value, "%d/%m/%Y").isoformat()
    except ValueError:
        pass
    return value


def clean(d):
    return {k: v for k, v in d.items() if v is not None}


def merge_filters(base, extra):
    out = dict(base or {})
    if isinstance(extra, dict):
        out.update({k: v for k, v in extra.items() if v is not None})
    return out


CLIENT = PmHubClient()

TOOLS = [
    {
        "name": "pmhub_me",
        "description": "Return the currently authenticated PM Hub user (GET /auth/me). Use this to confirm auth works and to learn the caller's user id before creating a task.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "pmhub_list_tasks",
        "description": "List PM Hub tasks (GET /tasks). Returns the API response, whose task array is in `data` and counts in `_count`. Pass nodeId to scope to one product/node, or rootNodeId for a whole tree.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "nodeId": {"type": "string", "description": "Scope tasks to one node/product."},
                "rootNodeId": {"type": "string", "description": "Scope tasks to a whole node tree."},
                "search": {"type": "string"},
                "status": {"type": "string"},
                "priority": {"type": "string"},
                "page": {"type": "integer", "default": 1},
                "limit": {"type": "integer", "default": 50},
                "sortBy": {"type": "string", "default": "createdAt"},
                "sortOrder": {"type": "string", "default": "desc"},
                "filters": {"type": "object", "description": "Any extra query parameters the API accepts, passed through as-is."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_my_tasks",
        "description": "List tasks assigned to the authenticated user (GET /tasks/my-tasks). Same filters as pmhub_list_tasks.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "nodeId": {"type": "string"},
                "rootNodeId": {"type": "string"},
                "search": {"type": "string"},
                "status": {"type": "string"},
                "priority": {"type": "string"},
                "page": {"type": "integer", "default": 1},
                "limit": {"type": "integer", "default": 50},
                "sortBy": {"type": "string", "default": "createdAt"},
                "sortOrder": {"type": "string", "default": "desc"},
                "filters": {"type": "object", "description": "Any extra query parameters, passed through as-is."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_get_task",
        "description": "Get one task by id (GET /tasks/<id>).",
        "inputSchema": {
            "type": "object",
            "properties": {"taskId": {"type": "string"}},
            "required": ["taskId"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_create_task",
        "description": "Create a PM Hub task (POST /tasks), the way the frontend does. nodeId and title are required. When assigneeId is omitted it defaults to the authenticated user, matching the frontend. dueDate accepts ISO or dd/MM/yyyy. branch is stored as metadata.git.branch.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "nodeId": {"type": "string"},
                "title": {"type": "string"},
                "description": {"type": "string"},
                "status": {"type": "string", "description": "Initial status value, e.g. a status id/code from the status template."},
                "priority": {"type": "string"},
                "taskType": {"type": "string"},
                "assigneeId": {"type": "string", "description": "Main assignee user id. Defaults to the caller."},
                "assigneeIds": {"type": "array", "items": {"type": "string"}, "description": "All assignees; the first is the main assignee, the rest become COLLABORATOR members."},
                "dueDate": {"type": "string"},
                "branch": {"type": "string", "description": "Git branch, stored as metadata.git.branch."},
                "reporterId": {"type": "string", "description": "Defaults to the caller."},
            },
            "required": ["nodeId", "title"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_update_task",
        "description": "Update a task (PATCH /tasks/<id>). Give the fields to change; `fields` is passed through as-is for anything not listed explicitly.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "taskId": {"type": "string"},
                "title": {"type": "string"},
                "description": {"type": "string"},
                "status": {"type": "string"},
                "priority": {"type": "string"},
                "taskType": {"type": "string"},
                "nodeId": {"type": "string"},
                "dueDate": {"type": "string"},
                "branch": {"type": "string"},
                "fields": {"type": "object", "description": "Extra fields to PATCH, merged in last."},
            },
            "required": ["taskId"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_update_task_status",
        "description": "Move a task to another status (PATCH /tasks/<id>/status with statusId). Look up valid status ids first with pmhub_task_status_templates or pmhub_node_statuses.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "taskId": {"type": "string"},
                "statusId": {"type": "string"},
            },
            "required": ["taskId", "statusId"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_delete_task",
        "description": "Delete a task (DELETE /tasks/<id>).",
        "inputSchema": {
            "type": "object",
            "properties": {"taskId": {"type": "string"}},
            "required": ["taskId"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_task_status_templates",
        "description": "List task status templates (GET /task-status-templates). Use this to find valid status ids before creating or moving a task.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "pmhub_node_statuses",
        "description": "List the statuses available for one node (GET /nodes/<id>/statuses).",
        "inputSchema": {
            "type": "object",
            "properties": {"nodeId": {"type": "string"}},
            "required": ["nodeId"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_task_meta_config",
        "description": "Return the task metadata config (GET /tasks/meta/config): priorities, task types and other allowed values.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "pmhub_list_nodes",
        "description": "List product/node tree entries (GET /nodes). Use this to find the nodeId a task must be attached to. Extra query parameters pass through in `filters`.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "page": {"type": "integer", "default": 1},
                "limit": {"type": "integer", "default": 50},
                "filters": {"type": "object", "description": "Extra query parameters, passed through as-is."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_get_node_tree",
        "description": "Get the tree under one node (GET /nodes/<id>/tree).",
        "inputSchema": {
            "type": "object",
            "properties": {"nodeId": {"type": "string"}},
            "required": ["nodeId"],
            "additionalProperties": False,
        },
    },
    {
        "name": "pmhub_list_departments",
        "description": "List departments (GET /departments). Use this to find a department before listing its members for assignee lookup.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
    },
    {
        "name": "pmhub_department_members",
        "description": "List members of one department (GET /departments/<id>/members). Use this to find a user id to assign a task to.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "departmentId": {"type": "string"},
                "page": {"type": "integer", "default": 1},
                "limit": {"type": "integer", "default": 50},
            },
            "required": ["departmentId"],
            "additionalProperties": False,
        },
    },
]


def call_tool(name, args):
    args = args or {}
    if name == "pmhub_me":
        return CLIENT.me()
    if name in ("pmhub_list_tasks", "pmhub_my_tasks"):
        params = merge_filters(
            {
                "nodeId": args.get("nodeId"),
                "rootNodeId": args.get("rootNodeId"),
                "search": args.get("search"),
                "status": args.get("status"),
                "priority": args.get("priority"),
                "page": args.get("page", 1),
                "limit": args.get("limit", 50),
                "sortBy": args.get("sortBy", "createdAt"),
                "sortOrder": args.get("sortOrder", "desc"),
            },
            args.get("filters"),
        )
        path = "/tasks/my-tasks" if name == "pmhub_my_tasks" else "/tasks"
        if name == "pmhub_my_tasks":
            params["myTasks"] = True
        return CLIENT.request("GET", path, params=params)
    if name == "pmhub_get_task":
        return CLIENT.request("GET", f"/tasks/{args['taskId']}")
    if name == "pmhub_create_task":
        me_id = CLIENT.my_user_id()
        assignee_ids = args.get("assigneeIds")
        if assignee_ids:
            main_assignee = assignee_ids[0]
            members = [{"userId": u, "role": "COLLABORATOR"} for u in assignee_ids[1:]]
        else:
            main_assignee = args.get("assigneeId") or me_id
            members = []
        body = clean({
            "reporterId": args.get("reporterId") or me_id,
            "assigneeId": main_assignee,
            "members": members or None,
            "nodeId": args["nodeId"],
            "title": args["title"],
            "description": args.get("description"),
            "status": args.get("status"),
            "priority": args.get("priority"),
            "taskType": args.get("taskType"),
            "dueDate": to_iso_date(args.get("dueDate")),
            "metadata": {"git": {"branch": args["branch"]}} if args.get("branch") else None,
        })
        return CLIENT.request("POST", "/tasks", body)
    if name == "pmhub_update_task":
        body = clean({
            "title": args.get("title"),
            "description": args.get("description"),
            "status": args.get("status"),
            "priority": args.get("priority"),
            "taskType": args.get("taskType"),
            "nodeId": args.get("nodeId"),
            "dueDate": to_iso_date(args.get("dueDate")),
            "metadata": {"git": {"branch": args["branch"]}} if args.get("branch") else None,
        })
        if isinstance(args.get("fields"), dict):
            body.update(args["fields"])
        if not body:
            raise ApiError("pmhub_update_task needs at least one field to change.")
        return CLIENT.request("PATCH", f"/tasks/{args['taskId']}", body)
    if name == "pmhub_update_task_status":
        return CLIENT.request(
            "PATCH", f"/tasks/{args['taskId']}/status",
            {"statusId": args["statusId"]},
        )
    if name == "pmhub_delete_task":
        return CLIENT.request("DELETE", f"/tasks/{args['taskId']}")
    if name == "pmhub_task_status_templates":
        return CLIENT.request("GET", "/task-status-templates")
    if name == "pmhub_node_statuses":
        return CLIENT.request("GET", f"/nodes/{args['nodeId']}/statuses")
    if name == "pmhub_task_meta_config":
        return CLIENT.request("GET", "/tasks/meta/config")
    if name == "pmhub_list_nodes":
        params = merge_filters(
            {"page": args.get("page", 1), "limit": args.get("limit", 50)},
            args.get("filters"),
        )
        return CLIENT.request("GET", "/nodes", params=params)
    if name == "pmhub_get_node_tree":
        return CLIENT.request("GET", f"/nodes/{args['nodeId']}/tree")
    if name == "pmhub_list_departments":
        return CLIENT.request("GET", "/departments")
    if name == "pmhub_department_members":
        params = {"page": args.get("page", 1), "limit": args.get("limit", 50)}
        return CLIENT.request(
            "GET", f"/departments/{args['departmentId']}/members", params=params
        )
    raise ApiError(f"Unknown tool: {name}")


def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        method = msg.get("method")
        req_id = msg.get("id")
        if method is None or req_id is None:
            # Notification (e.g. notifications/initialized): no reply.
            continue
        try:
            if method == "initialize":
                client_version = (msg.get("params") or {}).get("protocolVersion")
                send({
                    "jsonrpc": "2.0", "id": req_id,
                    "result": {
                        "protocolVersion": client_version or "2024-11-05",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                    },
                })
            elif method == "ping":
                send({"jsonrpc": "2.0", "id": req_id, "result": {}})
            elif method == "tools/list":
                send({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
            elif method == "tools/call":
                params = msg.get("params") or {}
                try:
                    result = call_tool(params.get("name"), params.get("arguments"))
                    send({
                        "jsonrpc": "2.0", "id": req_id,
                        "result": {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, default=str)}]},
                    })
                except ApiError as e:
                    send({
                        "jsonrpc": "2.0", "id": req_id,
                        "result": {"content": [{"type": "text", "text": f"Error: {e}"}], "isError": True},
                    })
                except Exception as e:  # never crash the server on one call
                    send({
                        "jsonrpc": "2.0", "id": req_id,
                        "result": {"content": [{"type": "text", "text": f"Error: {e}"}], "isError": True},
                    })
            else:
                send({
                    "jsonrpc": "2.0", "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                })
        except BrokenPipeError:
            break


if __name__ == "__main__":
    main()
