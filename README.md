# ZaloKC Bot — Sổ Công Nợ CTV Bán Kim Cương & AI Đọc Bill Chuyển Khoản

Hệ thống **Bot nhóm Zalo (`zca-js`) + Gemini Vision AI (`@google/genai`) + SQLite + Web Dashboard (Next.js)** dành riêng cho chủ shop bán Kim Cương (KC) quản lý nhiều nhóm cộng tác viên (CTV):
- Mỗi nhóm CTV có **rate KC riêng** (`rate kc 468`, `rate kc 469`...) và **1 sổ công nợ xuyên suốt**.
- Chỉ cần nhắn `add kc 50k` hoặc `@Hồ Ly add kc 250k` -> bot tự nhân rate, trừ vào số dư công nợ và phản hồi gọn đúng mẫu:
  ```text
  ADD KC: 250,000 | rate 468 | -117,000,000 đ
  Còn nợ: -190,613,030 đ
  ```
- CTV gửi ảnh **bill chuyển khoản** vào nhóm -> **Gemini AI** tự đọc số tiền, mã giao dịch, kiểm tra **khớp đúng STK nhận tiền của chủ shop**, chống gửi trùng xuyên mọi nhóm CTV và tự động cộng tiền trừ nợ.

---

## Danh sách câu lệnh trong nhóm Zalo CTV

> Hỗ trợ cả **tag `@Bot`** (VD: `@Hồ Ly add kc 250k`) lẫn **gõ trực tiếp** (VD: `add kc 50k`). Chỉ **Admin** (Trưởng/Phó nhóm hoặc UID Admin bạn cấu hình) mới chạy được các lệnh thay đổi tiền/rate.

| Lệnh | Ví dụ | Phản hồi / Tác dụng |
| :--- | :--- | :--- |
| `rate kc <giá>` | `rate kc 469` hoặc `rate kc 468.5` | Cài giá KC riêng cho nhóm hiện tại |
| `add kc <số>` | `add kc 50k` / `@Hồ Ly add kc 250k` | Bán KC -> trừ tiền (`số KC × rate`) vào công nợ & báo `Còn nợ: -... đ` |
| `tru kc <số>` | `tru kc 50k hủy đơn` | Trừ/hoàn KC -> cộng lại tiền giảm nợ |
| `ck <tiền>` / `+<tiền>` | `ck 50tr` / `+25tr` | Cộng tiền khách chuyển khoản thủ công |
| `tru tien <tiền>` / `-<tiền>` | `tru tien 5tr` / `-5tr` | Ghi nợ thêm tiền mặt |
| `@Bot Dư <tiền>` | `@Hồ Ly Dư 23000000` | **Bắt buộc `@Bot`**: đặt mốc số dư (`+23.000.000 VNĐ`), mọi tính toán sau lấy mốc này làm gốc |
| `@Bot nợ <tiền>` | `@Hồ Ly nợ 50000000` | **Bắt buộc `@Bot`**: đặt mốc nợ (`-50.000.000`), mọi tính toán sau lấy mốc này làm gốc |
| `no` / `check no` | `no` | Xem công nợ hiện tại, rate KC và tổng KC/CK hôm nay |
| `lich su` | `lich su` hoặc `lich su 15` | Xem các giao dịch gần nhất kèm mã `#K...`, `#B...` |
| `chot ngay` | `chot ngay` | Báo cáo chốt sổ cuối ngày của nhóm |
| `undo` | `undo` | Hoàn tác giao dịch gần nhất của nhóm |
| `duyet <mã>` / `huy <mã>` / `xoa <mã>` | `duyet B1234` / `xoa K5678` | Duyệt bill chờ, hủy bill hoặc xóa 1 dòng sổ |
| `bat bot` / `tat bot` | `bat bot` / `tat bot` | Bật/tắt bot theo dõi trong nhóm Zalo |
| *(CTV gửi ảnh bill CK)* | *(Gửi ảnh vào nhóm)* | AI đọc ảnh, đối chiếu STK nhận của anh, chống trùng mã GD và tự cộng trừ nợ |

---

## Hướng dẫn khởi chạy nhanh

### 1. Cài đặt Gemini API Key
Sao chép [.env.example](.env.example) thành `.env` và điền `GEMINI_API_KEY` (hoặc nhập trực tiếp trong mục **Kết nối Zalo & Cài đặt** trên Web Dashboard):
```powershell
Copy-Item .env.example .env
```

### 2. Chạy ứng dụng
```powershell
npm run dev
```
- **Web Dashboard**: `http://localhost:3000`
- **Backend Server**: `http://localhost:4000`

### 3. Quy trình sử dụng thực tế
1. Vào tab **STK Nhận & Admin**: thêm toàn bộ số tài khoản ngân hàng của anh (VCB, MB, Techcombank, ACB...) để AI đối chiếu đúng người nhận khi CTV gửi ảnh bill.
2. Vào tab **Kết nối Zalo & Cài đặt**: dán `GEMINI_API_KEY` -> nhấn **Đăng nhập bằng mã QR** (khuyến nghị dùng **nick Zalo phụ** làm bot như `@Hồ Ly`) -> **Đồng bộ nhóm Zalo**.
3. Bật công tắc xanh ở đúng các nhóm CTV cần theo dõi, đặt **Rate KC** riêng cho từng nhóm và cấp quyền Admin (nếu cần).
4. Trước khi chạy thật, có thể thử ngay ở tab **Test AI & Giả lập Zalo** với 2 nhóm Demo có sẵn (`CTV Minh Anh — Rate 468` và `CTV Hoàng Nam — Rate 469`).

---

## Kiểm thử & Build
```powershell
npm test        # Chạy bộ test tự động (parse lệnh KC, phân quyền Admin, khớp STK nhận, chống trùng xuyên nhóm)
npm run build   # Build production cho Server + Next.js Dashboard
npm start       # Chạy bản production
```
