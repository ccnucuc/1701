# 1701winzrx — Discord Bot

> **© 2026 WINZEX-1701ADMIN. Bảo lưu mọi quyền (All rights reserved).**

Bot Discord all-in-one viết bằng Node.js: phát nhạc 24/7, kinh tế **1701Coin**, sàn chứng khoán mô phỏng, boss thế giới, confession ẩn danh, thẻ sinh viên và công cụ quản lý server. Điều khiển bằng lệnh (prefix `*`) và nút bấm.

---

## Tính năng

| Nhóm | Nội dung |
| --- | --- |
| 🎵 Âm nhạc | Phát nhạc YouTube (dự phòng SoundCloud), treo bot trong kênh thoại 24/7, tự vào lại khi rớt kết nối |
| 🪙 Kinh tế 1701Coin | Daily có chuỗi ngày, săn thú, câu cá, làm việc, thuế 20%, biểu đồ chi tiêu `*tieusai` |
| 📈 Chứng khoán | 20 mã, phiên 30 giây có biểu đồ nến, danh mục dài hạn, cổ tức, tin tức thị trường |
| 🏦 Ngân hàng | Gửi/rút, tiết kiệm có kỳ hạn, vay vốn, cướp, nhà tù, cửa hàng vật phẩm |
| 🎰 Trò chơi | Tung xu, slots, tài xỉu, bầu cua và blackjack nhiều người, công an bắt cờ bạc |
| 🐉 Thú & Boss | Sưu tầm, nâng cấp, thách đấu, boss thế giới, sự kiện ngắn |
| 🏰 Xã hội | Bang hội, kết hôn, level chat, lì xì, nhiệm vụ ngày/tuần |
| 💌 Confession | Kênh confession có nút "Gửi" và "Bài tiếp theo", không lộ người gửi |
| 🎓 Thẻ sinh viên | `*profile` vẽ thẻ sinh viên dạng ảnh kèm ảnh đại diện, MSSV, ngành, GPA |
| 🛡️ Quản lý | `clear`, `kick`, `ban`, `warn`, chọn kênh thông báo `*noti`, chế độ bảo trì |

Gõ `*help` trong Discord để mở menu mục lục đầy đủ các lệnh.

> ⚠️ **1701Coin là tiền ảo**, chỉ dùng để giải trí trong bot, không có giá trị quy đổi ra tiền thật.

---

## Yêu cầu

- **Node.js 22 trở lên**
- Một ứng dụng bot trên [Discord Developer Portal](https://discord.com/developers/applications) với **Message Content Intent** được bật
- Host chạy được tiến trình Node 24/7 (có thể dùng host miễn phí hoặc VPS)
- Để voice hoạt động ổn định: host cho phép kết nối **UDP** ra ngoài

## Cài đặt

```bash
npm install
npm start
```

Nên xóa `node_modules` và `package-lock.json` cũ trước khi cài nếu nâng cấp từ bản cũ, để các gói voice được cập nhật đúng phiên bản.

## Cấu hình `.env`

Tạo file `.env` cạnh `index.js`:

```env
DISCORD_TOKEN=token_cua_bot
OWNERS_ID=ID_admin_1;ID_admin_2;ID_admin_3

# Tuỳ chọn
STATUS_PORT=3000
YT_COOKIES_FILE=cookies.txt
YT_COOKIE=
YT_PROXY=http://user:pass@host:port
```

| Biến | Bắt buộc | Ý nghĩa |
| --- | --- | --- |
| `DISCORD_TOKEN` | Có | Token của bot |
| `OWNERS_ID` | Nên có | ID các Owner, phân cách bằng `;`. Người đầu tiên là **Admin 1** (được dùng `*cmd`) |
| `STATUS_PORT` | Không | Mở `GET /status` (JSON) để xem trạng thái online hoặc bảo trì |
| `YT_COOKIES_FILE` | Không | Đường dẫn file cookies YouTube dạng Netscape (mặc định `cookies.txt` cạnh `index.js`) |
| `YT_COOKIE` | Không | Cookie YouTube cho `play-dl` |
| `YT_PROXY` | Không | Proxy cho yt-dlp khi YouTube chặn IP host |

### Quyền cần cấp cho bot

Xem kênh, Gửi tin nhắn, Nhúng liên kết, Đính kèm tệp, Kết nối và Nói (voice). Tuỳ tính năng dùng thêm: Quản lý tin nhắn (`*clear`), Kick/Ban/Moderate Members, Quản lý kênh (`*confession`, `*noti`), Tạo lời mời (`*servers`).

## Dữ liệu bot tự tạo

Bot lưu dữ liệu vào các file JSON cạnh `index.js`. **Hãy sao lưu thường xuyên** (một số host xóa file khi khởi động lại):

`economy.json` · `levels.json` · `clans.json` · `market.json` · `events.json` · `noti.json` · `status.json` · `confession.json` · `warns.json` · `stay.json`

Ngoài ra bot tự tải `yt-dlp` về cạnh `index.js` ở lần chạy đầu.

## Chế độ bảo trì và trạng thái

- `*baotri on <lý do>` / `*baotri off` (Owner): chỉ Owner dùng được lệnh, bot chuyển sang trạng thái "Không làm phiền".
- Đặt `STATUS_PORT` để mở `/status` trả về `online` / `maintenance` kèm độ trễ, thời gian chạy, số máy chủ.

## Xử lý sự cố nhanh

- **Voice cứ `connecting → signalling` rồi hết giờ**: cập nhật `@discordjs/voice` từ 0.19.2 trở lên và cài `@snazzah/davey`.
- **YouTube báo "Sign in to confirm you're not a bot"**: đưa `cookies.txt` (xuất từ tài khoản phụ) vào cạnh `index.js`, hoặc dùng `YT_PROXY`.
- **`*profile` không ra ảnh thẻ**: kiểm tra `@napi-rs/canvas` đã cài được trên host. Nếu không, bot tự dùng embed thay thế.

---

## Bản quyền và giấy phép

**Copyright © 2026 WINZEX-1701ADMIN. All rights reserved.**

Toàn bộ mã nguồn `index.js`, thiết kế thẻ sinh viên, hệ thống kinh tế 1701Coin, tên gọi "1701winzrx" / "1701Coin" cùng các nội dung khác do WINZEX-1701ADMIN tạo ra thuộc quyền sở hữu của WINZEX-1701ADMIN.

Không có giấy phép nào được cấp kèm theo dự án này. Khi chưa có sự đồng ý bằng văn bản của WINZEX-1701ADMIN, bạn **không được**:

- sao chép, chỉnh sửa, phân phối lại hoặc bán lại toàn bộ hay một phần mã nguồn;
- đổi tên, đổi thương hiệu rồi đăng tải như sản phẩm của mình;
- gỡ bỏ hoặc sửa thông báo bản quyền này.

Phần mềm được cung cấp "nguyên trạng" (as is), không kèm bất kỳ bảo đảm nào. Muốn xin phép sử dụng hoặc hợp tác, vui lòng liên hệ bên dưới.

### Thành phần của bên thứ ba

Bản quyền của WINZEX-1701ADMIN **không thay thế** quyền và giấy phép của bên thứ ba:

- **Inter** (phông chữ dùng cho thẻ sinh viên, đã cắt gọn và nhúng trong `index.js`): Copyright 2016 The Inter Project Authors (<https://github.com/rsms/inter>), phát hành theo **SIL Open Font License 1.1**.
- Các thư viện cài qua `npm` (như `discord.js`, `@discordjs/voice`, `@napi-rs/canvas`, `play-dl`...) và công cụ `yt-dlp` tải về lúc chạy thuộc bản quyền và giấy phép riêng của tác giả từng gói. Hãy xem giấy phép đi kèm trong `node_modules` hoặc kho mã nguồn tương ứng.

### Liên hệ

- Facebook: <https://www.facebook.com/botenlaZRX>
- Website: <https://17016789.oneapp.dev>
- Website: <https://izcintex.oneapp.dev>

---

<sub>1701winzrx · Powered by ZRX · © 2026 WINZEX-1701ADMIN</sub>
