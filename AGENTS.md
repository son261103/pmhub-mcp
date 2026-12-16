# Hướng dẫn cho agent dùng pmhub-mcp

File này dành cho agent (người hoặc AI) đã cắm MCP `pmhub` vào.
Đọc nó trước khi tạo, sửa hay đổi trạng thái task lần đầu.

## Bạn đang làm việc với cái gì

- `pmhub-mcp` là MCP server stdio cho PM Hub (https://pmhub.onluyen.work).
- Mỗi lần agent chạy là một tiến trình MCP riêng, với token của chính
  người dùng đó. Task tạo ra sẽ đứng tên người đó, không đứng tên
  người khác. Đừng bao giờ dùng chung một token cho cả team.
- Auth chỉ lấy từ biến môi trường của tiến trình MCP (`PMHUB_TOKEN`,
  hoặc `PMHUB_EMAIL` + `PMHUB_PASSWORD`). Đừng bao giờ nhận token hay
  mật khẩu qua tool argument, và đừng bao giờ in token, mật khẩu hay
  mã OTP ra câu trả lời, log hay file.

## Luồng làm việc bắt buộc

Làm đúng thứ tự này, đừng đoán ID:

1. Gọi `pmhub_me` trước. Nếu nó báo chưa xác thực hoặc 401, dừng lại
   và báo người dùng thay token, đừng tự đoán rồi tạo task.
2. Tìm nơi gắn task: gọi `pmhub_list_nodes`, nếu chưa đủ thì
   `pmhub_get_node_tree` với node cha, cho tới khi có `nodeId` thật
   từ API. Đừng bịa `nodeId`, đừng dùng tên sản phẩm thay cho ID.
3. Tìm trạng thái hợp lệ: gọi `pmhub_task_status_templates`, hoặc
   `pmhub_node_statuses` với đúng `nodeId` đó, cho tới khi có
   `statusId` thật. Đừng bịa trạng thái.
4. Tìm người gán nếu cần: `pmhub_list_departments`, rồi
   `pmhub_department_members` với đúng `departmentId` đó, cho tới
   khi có user ID thật. Không có người gán cụ thể thì để trống, server
   sẽ mặc định gán cho chính người gọi.
5. Tạo task bằng `pmhub_create_task` với `nodeId` và `title` bắt buộc.
   `description`, `priority`, `taskType`, `dueDate` (ISO hoặc
   `dd/MM/yyyy`), `branch` là tùy chọn.
6. Kiểm tra lại bằng `pmhub_get_task` với ID vừa trả về, rồi mới báo
   người dùng là tạo xong. Đừng báo tạo xong chỉ vì lệnh gọi không
   lỗi.
7. Đổi trạng thái bằng `pmhub_update_task_status` với `statusId` thật
   đã tra ở bước 3, rồi kiểm tra lại bằng `pmhub_get_task`.
8. Xóa task (`pmhub_delete_task`) chỉ khi người dùng nói rõ muốn xóa,
   và nói rõ ID nào sẽ bị xóa trước khi xóa.

## Quy tắc trình bày

- Khi liệt kê task, nói rõ task lấy từ đâu (`pmhub_list_tasks` hay
  `pmhub_my_tasks`), lọc theo gì, và tổng số nếu API trả về `_count`.
- Task trong API nằm trong trường `data`, không phải toàn bộ response.
- Khi một ID không tìm thấy, nói là không tìm thấy, đừng tự sửa ID
  thành cái gần giống rồi làm tiếp.
- Khi API trả lỗi, trích đúng thông điệp lỗi, đừng diễn giải thành
  thành công.

## Kiểm tra nhanh sau khi cắm MCP

Hỏi agent: "Gọi `pmhub_me` cho tôi." Nếu trả về đúng tên và email
của người dùng thì MCP đã cắm đúng. Nếu trả về lỗi xác thực thì
token trong env của agent chưa đúng, hoặc agent chưa được khởi động
lại sau khi đổi env.
