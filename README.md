# pmhub-mcp

MCP server (stdio) cho PM Hub — https://pmhub.onluyen.work — để agent tự
tạo task, xem task, đổi trạng thái task mà không cần mở giao diện web.

Chạy bằng `npx` như các MCP khác, không cần clone repo:

```bash
npx -y pmhub-mcp
```

## Mỗi người dùng token của mình

MCP stdio chạy một tiến trình riêng cho từng người dùng, nên task sẽ
đứng tên người đó: server lấy `reporterId` và người gán mặc định từ
`/auth/me` của token đang chạy. Đừng dùng chung một token cho cả team.

Mỗi người cấu hình agent của mình như sau (điền token của chính mình):

```json
{
  "mcpServers": {
    "pmhub": {
      "command": "npx",
      "args": ["-y", "pmhub-mcp"],
      "env": {
        "PMHUB_TOKEN": "<token PM Hub của bạn>"
      }
    }
  }
}
```

Với Claude Code:

```bash
claude mcp add pmhub -- npx -y pmhub-mcp
# rồi set PMHUB_TOKEN vào môi trường trước khi chạy claude
```

## Cắm vào từng agent

Tất cả các agent dưới đây đều dùng chung một cấu hình: lệnh `npx`,
package `pmhub-mcp`, và token của chính người dùng trong `env`.
Chỉ khác chỗ đặt file cấu hình.

- **Claude Code:** chạy lệnh ở trên, rồi khởi động lại Claude Code.
  Hoặc thêm tay vào file cấu hình MCP của Claude Code với JSON chung
  ở dưới.
- **Cursor:** mở Settings > MCP > Add new global MCP server, dán
  JSON chung ở dưới, điền token của bạn, lưu lại rồi khởi động lại
  Cursor.
- **VS Code (Copilot):** tạo file `.vscode/mcp.json` trong project
  với JSON chung ở dưới, điền token của bạn, rồi khởi động lại
  VS Code.
- **Codex:** thêm vào `~/.codex/config.toml`:

```toml
[mcp_servers.pmhub]
command = "npx"
args = ["-y", "pmhub-mcp"]
env = { PMHUB_TOKEN = "<token PM Hub của bạn>" }
```

- **Agent MCP bất kỳ hỗ trợ stdio:** dùng JSON chung này:

```json
{
  "mcpServers": {
    "pmhub": {
      "command": "npx",
      "args": ["-y", "pmhub-mcp"],
      "env": {
        "PMHUB_TOKEN": "<token PM Hub của bạn>"
      }
    }
  }
}
```

Sau khi cắm xong, **khởi động lại agent** rồi kiểm tra bằng cách
nhờ agent gọi `pmhub_me`. Nếu nó trả về đúng tên và email của bạn
thì đã cắm đúng. Nếu nó báo chưa xác thực thì token trong env chưa
đúng, hoặc agent chưa được khởi động lại sau khi đổi env.

Lưu ý khi package vừa mới publish: npm có thể mất vài phút để
phát hành bản mới. Nếu `npx` báo không tìm thấy version `0.1.0`
hoặc không xác định được executable, chờ vài phút rồi kiểm tra lại
bằng `npm view pmhub-mcp@0.1.0`, đừng vội đổi tên package hay
publish lại cùng version (npm không cho publish đè version đã có).

File `AGENTS.md` trong repo này là hướng dẫn luồng làm việc cho
agent sau khi đã cắm MCP: gọi `pmhub_me` trước, tra `nodeId` và
`statusId` thật từ API rồi mới tạo task, tạo xong kiểm tra lại
bằng `pmhub_get_task`.

## Lấy token

Cách dùng được ngay: đăng nhập PM Hub bằng Microsoft trên trình duyệt
như bình thường, copy token trong Local Storage (`pmhub_auth_token`),
điền vào env của agent mình. Hết hạn thì copy lại một lần.

Cách tự động hoàn toàn: dùng email + mật khẩu PM Hub thay cho token.
Server sẽ tự đăng nhập lấy token mới, và đăng nhập lại khi gặp 401:

```json
{
  "mcpServers": {
    "pmhub": {
      "command": "npx",
      "args": ["-y", "pmhub-mcp"],
      "env": {
        "PMHUB_EMAIL": "<email công việc @edmicro.vn>",
        "PMHUB_PASSWORD": "<mật khẩu PM Hub>"
      }
    }
  }
}
```

Điền cả token và email/mật khẩu cũng được: bình thường dùng token,
token hết hạn (401) thì server tự đăng nhập bằng email/mật khẩu một
lần rồi thử lại.

Không bao giờ truyền token hay mật khẩu qua tool argument của agent:
server chỉ đọc từ biến môi trường của chính tiến trình MCP, hoặc từ
file `.env` ở thư mục làm việc, hoặc từ file chỉ chứa token mà
`PMHUB_TOKEN_FILE` trỏ tới. Biến môi trường thật luôn thắng `.env`.

Microsoft 365 OAuth là luồng trình duyệt (PKCE, không có endpoint
refresh trong frontend PM Hub), nên không chạy headless trong MCP này.
Muốn dùng tài khoản Microsoft thì lấy token PM Hub sau khi đăng nhập
Microsoft xong, như cách trên.

## API và tool trong bản 0.3.0

- **Task** — `pmhub_list_tasks` và `pmhub_my_tasks` mặc định lấy task cha. List giữ nguyên `data`, `_count` và `meta` từ API nếu có. Dùng `pmhub_task_board` cho Kanban, `pmhub_default_task_status_template` cho workflow mặc định và nhóm `pmhub_*_subtask` để tạo, xem, sửa hoặc xóa task con. Tạo và cập nhật task hỗ trợ `departmentId` và `milestoneId`.
- **Node và sản phẩm** — `pmhub_list_nodes` hỗ trợ lọc theo loại, phòng ban, thành viên và `isRoot`. `pmhub_node_meta_config` trả danh mục cấu hình, còn `pmhub_node_types` đọc `nodeTypes` từ danh mục này. Có tool quản lý node, trạng thái, thành viên và quan hệ cha.
- **Phòng ban và người dùng** — `pmhub_department_members` hỗ trợ `search`, `status` và `jobRole`. `pmhub_get_department` tìm ID chính xác trong danh sách phòng ban. `pmhub_get_user` với `userId: "me"` dùng `/auth/me`. Có tool tra nhóm quyền, cập nhật hồ sơ và quản lý người dùng hoặc trưởng phòng theo quyền trên PM Hub.
- **Tài liệu** — `pmhub_search_documents` dùng `GET /documents?search=…`. `pmhub_document_meta_config` trả danh mục loại, nhà cung cấp và trạng thái. `pmhub_document_types` đọc `categories`. `pmhub_list_root_node_documents` lấy danh sách tài liệu theo sản phẩm, mỗi lần một trang. Có tool xem phiên bản, đổi trạng thái, quản lý thành viên và gắn hoặc tháo liên kết với task.

### Chuyển từ bản 0.2.0

- Khi lọc tài liệu, `nodeId` vẫn là bí danh cho `entityType=NODE` và `entityId`. `type` vẫn là bí danh cho `documentKind` và `query` là bí danh cho `search`.
- Khi tạo tài liệu, dùng `title`, `entityType` (`NODE` hoặc `TASK`), `entityId` và `documentKind`. Có thể truyền thêm `categoryLabel`, `provider` và `externalUrl` theo cấu hình tài liệu.
- `pmhub_download_document` trả liên kết `externalUrl` từ bản ghi tài liệu. Bản này ngừng quảng bá `pmhub_document_tree`, `pmhub_list_document_folders`, `pmhub_document_upload_info` và `pmhub_upload_document` vì chưa xác minh được API thư mục và chuyển file trong frontend hiện tại. Để xem tài liệu theo cây sản phẩm, dùng `pmhub_get_node_tree` cùng `pmhub_list_root_node_documents`.

Hợp đồng được đối chiếu tĩnh từ các chunk frontend PM Hub phục vụ ngày 2026-12-16. Bằng chứng REA cho task là `ev_adacc9915d5fd19a0efeb3dfa030ce24254aa280d9fd8e21e67bc4c0f20569d3` và cho các chunk tài liệu, node, phòng ban là `ev_b498ba7a068cf3126695c10e5974395d81143bb2cccd783c1e02821260fcaae3`. Quyền và phản hồi thực tế trên backend cần xác nhận bằng token hợp lệ. Luồng kết nối GitLab thuộc giao diện trình duyệt vì hợp đồng lưu tích hợp trên máy chủ chưa được xác nhận và luồng yêu cầu token riêng.

Luồng task trong [AGENTS.md](AGENTS.md) bắt đầu bằng `pmhub_me`, sau đó tra node, workflow và người gán trước khi tạo hoặc đổi trạng thái. Dùng `pmhub_get_task` để xác minh kết quả.

### Chạy bản đã build trong workspace

Mở cấu hình MCP hiện có và đặt `command` thành `node`, `args` thành `["/home/ubuntu/Works/pmhub-mcp/dist/index.js"]`. Giữ thông tin xác thực trong env của tiến trình MCP. Khởi động lại client sau khi thay cấu hình rồi gọi `pmhub_me` để kiểm tra.

## Phát triển và đăng lên npm

Yêu cầu: Node >= 20.

```bash
npm install
npm run build
npm test
```

`npm test` chạy MCP đã build qua stdio với HTTP giả lập trên loopback.
Bộ test đối chiếu method, URL, tham số, payload và lỗi API bằng token giả.

Tên package `pmhub-mcp` đã kiểm tra là chưa có trên npm registry
(ngày 2026-10-30). Để đăng, người có tài khoản npm chạy, theo đúng
thứ tự này — thiếu `npm install` thì `prepare` sẽ không tìm thấy
`tsc` và publish lỗi `tsc: not found`, kèm cảnh báo bin `dist/index.js`
chưa tồn tại, vì `dist` chỉ được tạo ra khi build:

```bash
npm install
npm run build
npm test
npm login
npm publish --access public
```

Sau đó người khác dùng được ngay bằng `npx -y pmhub-mcp`, không cần
cài gì thêm. Muốn đăng private thì dùng `--access restricted` (cần
tài khoản npm trả phí hoặc registry nội bộ) hoặc scope riêng.

## Bản Python cũ

Thư mục gốc trước đây có bản Python (`server.py`, chỉ dùng stdlib)
cho máy không có Node, ví dụ máy rose. Bản TypeScript này là bản
chính để phân phối qua npm; bản Python vẫn giữ lại để chạy trên máy
không có Node, với cùng 15 tool và cùng logic auth.
