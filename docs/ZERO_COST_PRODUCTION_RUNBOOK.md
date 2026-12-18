# Tanage Layer 8 — Cẩm Nang Vận Hành Production 24/7 Chi Phí 0 Đồng

Tài liệu này hướng dẫn từng bước triển khai **Tanage** chạy 24/7 với **0 đồng chi phí hạ tầng**, bảo vệ tuyệt đối quyền riêng tư cho 10 ốc đảo cá nhân (`Zero-PII Observability`), chứng chỉ HTTPS tự động qua **Caddy 2.11**, triển khai tự động kèm **Auto-Rollback** trên **GitHub Actions**, và sao lưu mã hóa đối xứng **AES-256-GCM (`TNGB` v1)** đẩy lên **Cloudflare R2**.

---

## 1. Kiến Trúc Hạ Tầng 0 Đồng

| Thành phần | Dịch vụ miễn phí khuyến nghị | Vai trò trong Tanage |
| :--- | :--- | :--- |
| **Máy chủ 24/7** | Oracle Cloud Always Free (`VM.Standard.A1.Flex` ARM64 hoặc AMD64) | Chạy 4 container: `postgres:17-alpine`, `tanage-api`, `tanage-worker`, `caddy:2.11-alpine` |
| **Chứng chỉ HTTPS** | Caddy 2.11 (Let's Encrypt + tự dự phòng ZeroSSL) | Tự cấp & gia hạn TLS cho tên miền `.id.vn`, tên miền riêng hoặc `*.duckdns.org` |
| **Kho ảnh Container** | GitHub Container Registry (`ghcr.io`) | Lưu image `linux/arm64` / `linux/amd64` miễn phí (chạy mượt cả repo Private) |
| **Hàng đợi & CSDL** | PostgreSQL 17 nội bộ (`expose: 5432` không mở ra ngoài) | Lưu 26 bảng Drizzle + hàng đợi 2 chặng (`PgJobQueueAdapter`), không tốn RAM cho Redis |
| **Kho tệp & Backup** | Cloudflare R2 (10 GB miễn phí, 0đ egress) | Lưu tệp đính kèm Presigned 60s/15m và bản sao lưu mã hóa `AES-256-GCM` xoay vòng 14 ngày |
| **Giám sát lỗi** | Pino JSON + First-party Telemetry (+ Sentry Free tùy chọn) | Khử sạch PII, token S3, `/local-put/:token`, email và mật khẩu |

---

## 2. Bước 1 — Khởi Tạo Máy Ảo Oracle Cloud Always Free

1. Tạo máy ảo **Ubuntu 22.04 / 24.04** (ARM64 Ampere A1: khuyến nghị `2 OCPU / 12 GB RAM` hoặc `1 OCPU / 6 GB RAM` trong hạn mức Always Free).
2. Trong **Oracle Cloud Console -> Networking -> Virtual Cloud Networks -> Security List -> Ingress Rules**, mở 3 luật nhận lưu lượng từ `0.0.0.0/0`:
   - `TCP` cổng `80` (HTTP redirect & ACME HTTP-01)
   - `TCP` cổng `443` (HTTPS / HTTP/2)
   - `UDP` cổng `443` (HTTP/3 QUIC cho Caddy 2.11)
3. SSH vào máy ảo và chạy kịch bản khởi tạo tự động (tự cài Docker, tạo Swap 2GB, đặt múi giờ `Asia/Ho_Chi_Minh`, chèn luật `iptables`/`ip6tables -I INPUT 1` vượt qua dòng `REJECT` mặc định của Oracle Ubuntu, lưu vĩnh viễn qua `netfilter-persistent save` và gắn lịch cron sao lưu `03:15` sáng giờ Việt Nam):

```bash
sudo bash scripts/bootstrap-oracle-free-vps.sh
```

> **Kiểm tra sau khi khởi động lại (`sudo reboot`):**
> Chạy `sudo iptables -L INPUT -n --line-numbers` và xác nhận 3 dòng `ACCEPT` cho cổng `80/tcp`, `443/tcp`, `443/udp` nằm ở đầu bảng (trước dòng `REJECT`).

---

## 3. Bước 2 — Trỏ Tên Miền & Cấu Hình Cloudflare R2

1. **Trỏ DNS:** Tạo bản ghi `A` (trỏ tới Public IPv4 của VPS) cho tên miền (ví dụ `tanage.yourdomain.id.vn` hoặc `mytanage.duckdns.org`). Nếu dùng Cloudflare DNS, để trạng thái **DNS Only (đám mây xám)** ở lần đầu để Caddy 2.11 cấp chứng chỉ Let's Encrypt/ZeroSSL trực tiếp.
2. **Tạo Bucket Cloudflare R2 (tùy chọn — nếu bỏ trống Tanage tự dùng chế độ `local-signed` trên volume Docker):**
   - Tạo bucket riêng tư (ví dụ `tanage-private-vault`), tạo API Token quyền **Object Read & Write** chỉ cho bucket đó.
   - Chạy lệnh sau tại máy phát triển để lấy JSON cấu hình CORS chuẩn cho R2:
     ```bash
     pnpm storage:cors
     ```
   - Dán kết quả vào **R2 Bucket -> Settings -> CORS Policy**.

---

## 4. Bước 3 — Tạo Tệp Môi Trường `.env.production` Trên VPS

Sao chép [.env.production.example](../.env.production.example) sang `/opt/tanage/.env.production` và khóa quyền truy cập:

```bash
cp .env.production.example /opt/tanage/.env.production
chmod 600 /opt/tanage/.env.production
```

Tạo các khóa bí mật ngẫu nhiên chuẩn mật mã:

```bash
# BETTER_AUTH_SECRET (64 ký tự hex)
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"

# POSTGRES_PASSWORD (32 ký tự base64url)
node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"

# BACKUP_ENCRYPTION_KEY (BẮT BUỘC >= 32 ký tự cho AES-256-GCM — lưu thêm 1 bản ngoại tuyến an toàn!)
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"

# Khóa VAPID cho thông báo Web Push iOS/Android
pnpm vapid:gen
```

> **CẢNH BÁO QUAN TRỌNG:** `BACKUP_ENCRYPTION_KEY` không thể khôi phục nếu bị mất. Hãy lưu 1 bản sao khóa này trong trình quản lý mật khẩu cá nhân (Bitwarden / Apple Passwords) để có thể giải mã bản sao lưu từ Cloudflare R2 khi cần cứu hộ thảm họa.

---

## 5. Bước 4 — Khởi Tạo Git, Thiết Lập GitHub Actions CI/CD & Tự Động Rollback

> **Lưu ý quan trọng về lỗi "Không thể mở do máy chủ đã dừng phản hồi":**
> Nếu bạn cài PWA ra Màn hình chính từ máy chủ dev cục bộ (`localhost` hoặc IP Wi-Fi LAN chạy trên terminal máy tính), biểu tượng đó chỉ trỏ về máy tính của bạn (chế độ `pnpm dev` còn tắt Service Worker, và địa chỉ `http://192.168.x.x` không được iOS/Android cấp quyền đăng ký Service Worker). Khi tắt terminal, app trên điện thoại sẽ mất kết nối ngay.
> - Để kiểm thử offline đúng chuẩn trên máy phát triển: chạy `pnpm build && pnpm pwa:verify && pnpm preview` (trên `http://localhost:4173` hoặc HTTPS có chứng chỉ tin cậy).
> - Để mở app 24/7 trên điện thoại mọi lúc ngay cả khi tắt máy tính: bắt buộc triển khai lên máy chủ VPS có HTTPS công khai theo các bước bên dưới.

Nếu workspace chưa gắn Git remote, khởi tạo và đẩy mã nguồn lên kho GitHub (file `.gitattributes` đã khóa LF cho `*.sh` / `Dockerfile` / `Caddyfile` để tránh lỗi CRLF trên Windows, và `.gitignore` đã loại trừ `.env.production`):

```bash
git init -b main
git add .
git commit -m "chore: configure full Tanage PWA production infrastructure"
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

Vào **GitHub Repo -> Settings -> Secrets and variables -> Actions**:

- **Secrets (bắt buộc để tự động deploy lên VPS):**
  - `VPS_SSH_HOST`: IP công khai hoặc tên miền SSH của VPS.
  - `VPS_SSH_USER`: Tên tài khoản SSH (ví dụ `ubuntu`).
  - `VPS_SSH_KEY`: Nội dung khóa riêng SSH (tạo riêng 1 cặp Ed25519 cho deploy: `ssh-keygen -t ed25519 -f ~/.ssh/tanage_ci`).
  - `VPS_SSH_PORT` *(tùy chọn, mặc định `22`)*.
- **Variables (tùy chọn):**
  - `DEPLOY_PLATFORM`: `linux/arm64` (mặc định cho Oracle Ampere A1) hoặc `linux/amd64`.
  - `VPS_DEPLOY_DIR`: `/opt/tanage` (mặc định).
  - `VITE_SENTRY_DSN`: Bỏ trống nếu vận hành 100% hộp đen nội bộ; chỉ điền khi muốn bật chunk tải lười `@sentry/react`.

Mỗi lần đẩy mã lên nhánh `main`:
1. `.github/workflows/deploy.yml` đóng gói ảnh container đa kiến trúc, gắn mã `TANAGE_BUILD_SHA` và đẩy lên `ghcr.io`.
2. Đồng bộ `docker-compose.prod.yml`, `infra/caddy/Caddyfile` và `scripts/{deploy-vps,restore-postgres}.sh` lên VPS.
3. Đăng nhập `ghcr.io` trên VPS bằng `GITHUB_TOKEN` ngắn hạn (hỗ trợ cả kho Private không cần tạo PAT vĩnh viễn).
4. `scripts/deploy-vps.sh` khởi chạy đủ 4 container (`postgres`, `tanage-api`, `tanage-worker`, `caddy`), chờ tối đa 60 giây xác nhận `tanage-worker` đạt `healthy` **VÀ** `/api/v1/health/ready` bên trong `tanage-api` báo `ok: true` + khớp `buildSha`. Nếu lỗi sẽ in 80 dòng log cuối của cả API và Worker rồi **tự động Rollback về ảnh cũ**.

---

## 6. Bước 5 — Sao Lưu, Kiểm Thử Giải Mã & Khôi Phục Thảm Họa (`TNGB` AES-256-GCM)

### 6.1. Chạy sao lưu thủ công ngay lập tức
(Tự động chạy hằng ngày lúc `03:15` giờ Việt Nam qua `/etc/cron.d/tanage-backup`):

```bash
docker compose --env-file /opt/tanage/.env.production -f /opt/tanage/docker-compose.prod.yml \
  exec -T tanage-worker node --enable-source-maps dist-server/backup-postgres.mjs
```

### 6.2. Kiểm thử toàn vẹn & giải mã an toàn (KHÔNG ghi đè CSDL)

```bash
# Kiểm thử bản mới nhất từ Cloudflare R2
bash /opt/tanage/scripts/restore-postgres.sh --latest-r2 --verify-only

# Hoặc kiểm thử 1 tệp cục bộ trong volume /app/.data/backups
bash /opt/tanage/scripts/restore-postgres.sh \
  --file /app/.data/backups/tanage-pg-YYYYMMDD-HHMMSSZ.dump.enc --verify-only
```

### 6.3. Khôi phục toàn bộ cơ sở dữ liệu (Yêu cầu xác nhận `--confirm-overwrite`)

```bash
# 1. Tạm dừng tanage-api để tránh ghi mới trong lúc restore
docker compose --env-file /opt/tanage/.env.production -f /opt/tanage/docker-compose.prod.yml stop tanage-api

# 2. Khôi phục PostgreSQL từ bản mới nhất trên R2 (thêm --media-r2-key nếu cần khôi phục kho local-signed)
bash /opt/tanage/scripts/restore-postgres.sh --latest-r2 --confirm-overwrite

# 3. Khởi động lại tanage-api và kiểm tra sức khỏe
docker compose --env-file /opt/tanage/.env.production -f /opt/tanage/docker-compose.prod.yml start tanage-api
```

---

## 7. Xử Lý Sự Cố Thường Gặp

- **Caddy không cấp được chứng chỉ HTTPS:** Kiểm tra 3 cổng `80/tcp`, `443/tcp`, `443/udp` trên cả **Oracle VCN Security List** lẫn `sudo iptables -L INPUT -n`, xem log `docker compose -f /opt/tanage/docker-compose.prod.yml logs --tail 80 caddy`.
- **Xem nhật ký Zero-PII máy chủ:**
  ```bash
  docker compose --env-file /opt/tanage/.env.production -f /opt/tanage/docker-compose.prod.yml logs -f tanage-api tanage-worker
  ```
- **iPhone PWA bị kẹt bản cũ sau khi deploy:** Mở **Cài đặt -> Hộp Đen Chẩn Đoán & Hệ Thống (Tầng 8) -> Kiểm tra cập nhật Service Worker ngay** (hoặc ứng dụng tự kích hoạt `SKIP_WAITING` + chờ `controllerchange` nếu phát hiện lệch chunk JS).
