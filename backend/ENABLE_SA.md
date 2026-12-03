# Tài khoản SQL Server cho dự án

Cấp một tài khoản SQL riêng cho backend bản đồ và một tài khoản riêng cho Portal. Gán quyền theo database và nghiệp vụ của từng tài khoản.

- Với backend bản đồ, cung cấp `DB_SERVER`, `DB_NAME`, `DB_USER` và `DB_PASSWORD` hoặc cung cấp `DB_CONNECTION_STRING` qua môi trường.
- Với Portal, dùng `PORTAL_DB_USER` và `PORTAL_DB_PASSWORD` hoặc hồ sơ DPAPI của launcher Windows.
- Sau khi build backend, chạy `node backend/check-auth.js` để kiểm tra kết nối bằng một truy vấn đọc.
