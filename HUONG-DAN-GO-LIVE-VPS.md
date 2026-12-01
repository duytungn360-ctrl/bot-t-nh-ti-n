# Hướng Dẫn Đẩy ZaloKC Bot Lên Windows VPS (Go-Live 24/7)

## Phần 1: Trước khi bật trên VPS (RẤT QUAN TRỌNG)
> **Tắt bot ở máy cá nhân trước!**
> Vì phiên Zalo Web (`data\zalo-session.json`) chỉ chạy ổn định trên **1 máy tại 1 thời điểm**, hãy tắt cửa sổ chạy `npm run dev` ở máy cá nhân trước khi chạy `1-CAI-DAT-VPS.bat` trên VPS (để 2 máy không đá phiên Zalo của nhau).

---

## Phần 2: Cài đặt trên Windows VPS (làm 1 lần duy nhất — ~3 phút)

1. **Cài Node.js 24 LTS** (nếu VPS chưa có):
   - Tải tại: `https://nodejs.org/` (chọn bản **24.x LTS** hoặc **22.15+ LTS**), bấm Next cài mặc định.
   - Cài thêm **Google Chrome** trên VPS nếu chưa có.
2. **Copy & giải nén gói Go-Live lên VPS**:
   - Copy file `ZaloKC-GoLive-YYYYMMDD-HHmm.zip` lên VPS (kéo thả / Ctrl+C ➔ Ctrl+V qua Remote Desktop).
   - Giải nén ra **`C:\ZaloKC`** (sao cho bên trong `C:\ZaloKC` có ngay file `1-CAI-DAT-VPS.bat`).
3. **Chạy cài đặt 1 chạm**:
   - Bấm chuột phải vào **`1-CAI-DAT-VPS.bat`** ➔ chọn **Run as administrator** *(để tự cài luôn lịch backup DB mỗi 03:00 sáng)*.
   - Script sẽ tự cài thư viện, build bản Production, khởi chạy 24/7 bằng PM2, và báo xanh **GO-LIVE THÀNH CÔNG**.
4. **Cài Chrome Extension (`v2.8.0`) & ghim 3 tab trên Chrome của VPS**:
   - Mở Chrome trên VPS ➔ gõ `chrome://extensions` ➔ bật **Developer mode** (góc trên phải) ➔ bấm **Load unpacked** ➔ chọn thư mục `C:\ZaloKC\chrome-extension`.
   - Mở Web Dashboard tại `http://localhost:3000` ➔ vào tab **BCMS** ➔ copy **Bridge Token** dán vào popup Extension ZaloKC.
   - Đăng nhập & mở sẵn **3 tab (bấm chuột phải chọn Pin / Ghim tab)**:
     1. `https://bcms.live/`
     2. `https://bcms.live/fund/history`
     3. `https://www.bigo.tv/static-fed/reseller/index.html?source=quickly_pay#/withdrawOrderList`
   - Vào `chrome://settings/performance` ➔ **Tắt Memory Saver (Trình tiết kiệm bộ nhớ)** để tab không bị ngủ.
5. **Quy tắc thoát Remote Desktop (RDP) để chạy 24/7**:
   - Khi xong việc, **CHỈ BẤM DẤU `X`** ở thanh trên cùng cửa sổ Remote Desktop để đóng màn hình.
   - **KHÔNG bấm Start ➔ Sign out / Log off** (Sign out sẽ tắt luôn trình duyệt Chrome!).

---

## Phần 3: Cách cập nhật khi có file Hotfix (từ giờ về sau)

Mỗi lần sửa lỗi hoặc thêm tính năng, chỉ cần nhận 1 file `hotfix-YYYYMMDD-NN-xxx.zip` rất nhẹ (~20 KB):

1. Copy file `hotfix-*.zip` vào thư mục **`C:\ZaloKC\hotfixes\`** trên VPS.
2. Bấm đúp **`2-CAP-NHAT-HOTFIX.bat`** *(hoặc kéo thả thẳng file `.zip` lên biểu tượng `2-CAP-NHAT-HOTFIX.bat`)*.
3. Script sẽ tự động:
   - Backup nóng toàn bộ DB trước khi cập nhật (`data\backups\before-hotfix-...db`).
   - **Tuyệt đối không đụng** vào thư mục `data\`, sổ công nợ, hay phiên đăng nhập Zalo.
   - Ghi đè đúng file code mới, tự build lại & restart PM2 trong vài giây.
   - Nếu hotfix có sửa Chrome Extension, màn hình sẽ hiện cảnh báo màu vàng nhắc anh bấm nút **Reload (↻)** trong `chrome://extensions` và F5 lại tab `bcms.live` / `bigo.tv`.

---

## Công cụ vận hành nhanh trong `C:\ZaloKC\`
- `3-XEM-TRANG-THAI.bat`: Xem trạng thái Server + Web + kết nối Zalo + 15 dòng log mới nhất.
- `4-BACKUP-NGAY.bat`: Sao lưu DB SQLite an toàn tức thì ra `data\backups\` (tự giữ 30 bản gần nhất).
