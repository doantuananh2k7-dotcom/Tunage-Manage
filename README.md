# Tanage — Tầng 1: PWA App Shell & Native Lifecycle

Hệ điều hành cá nhân quản lý **Nhịp sống (`routine`)**, **Học vụ (`academics`)**, **Code Lab (`codelab`)** và **Dạy thêm (`tutoring`)**.

## Lệnh phát triển
- `pnpm dev`: Chạy dev server (tắt SW để giữ HMR mượt).
- `pnpm dev:pwa`: Chạy dev server kèm Service Worker (`VITE_PWA_DEV=true`).
- `pnpm pwa:assets`: Sinh lại toàn bộ icon, maskable icon, apple-touch-icon và 36 Apple Splash Screen (Light `#F3F8F5` + Dark `#0A1310`).
- `pnpm typecheck`: Chạy `tsc -b` kiểm tra tách biệt DOM (`tsconfig.app.json`) và WebWorker (`tsconfig.sw.json`).
- `pnpm build` / `pnpm preview`: Biên dịch production và chạy bản xem trước.

## Quy trình thay Icon 3D (.png 1024×1024) — Đúng 2 bước
1. Chép tệp ảnh Icon 3D độ phân giải `1024×1024` vào `public/brand/icon-source.png` (`pwa-assets.config.ts` tự động ưu tiên `.png` đè lên `icon-source.svg`).
2. Chạy `pnpm pwa:assets && pnpm build`.

## 5 Kịch bản nghiệm thu Tầng 1
1. **iOS Safari Standalone**: Cài lên Home Screen iPhone, đổi qua lại Light/Dark kiểm tra tương phản thanh trạng thái (`default` + đệm nền `safe-area-inset-top`), không đè Dynamic Island / thanh vuốt đáy; mở ngăn kéo `+` bật bàn phím ảo kiểm tra thanh đáy tự ẩn và form bám đỉnh bàn phím không nhảy khung.
2. **Android Chrome & In-App WebView**: Kiểm tra maskable icon, nhấn giữ icon thấy 3 shortcuts (`Nhịp sống hôm nay`, `Ca dạy thêm`, `Code Lab`), hộp thoại cài đặt 1 chạm; đổi User-Agent sang `Zalo` hoặc `FBAV` thấy thanh hướng dẫn thoát trình duyệt nhúng + sao chép link.
3. **Offline-First & Shortcuts**: Ngắt mạng (Airplane Mode / DevTools Offline), mở app từ Home Screen hoặc trực tiếp `/?tab=tutoring` -> nạp tức thì App Shell từ precache, chuyển mượt cả 4 tab và hiện huy hiệu `Ngoại tuyến`.
4. **Bảo toàn nháp & Resume**: Gõ nháp trong ngăn kéo `+` (lưu ngay xuống `tanage:v1:capture-draft`), ẩn app xuống nền rồi mở lại -> dữ liệu nháp còn nguyên, đồng hồ/lời chào cập nhật êm không chớp trắng.
5. **Non-Disruptive Prompt Update**: Sửa nhẹ một dòng UI, chạy `pnpm build && pnpm preview` -> hiện Toast `"Tanage đã có bản cập nhật mới — Chạm để áp dụng"`, chỉ tải lại đúng 1 lần khi bấm xác nhận.
