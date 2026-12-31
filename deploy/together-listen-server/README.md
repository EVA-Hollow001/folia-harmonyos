# Folia 一起听自建 NAS 服务端

面向 [`jiafee-together-listen`](https://github.com/JiafeeJF/jiafee-together-listen)（1.5.1）的独立常驻 Node.js + Docker 权威服务端，支持 **Folia 平板/桌面端零改动直连**。

## 特性

- **双协议同端口 (`17861`)**：同时支持 `MINERADIO/1` 原生 TCP 与 WebSocket (`ws://` / `wss://`，路径 `/together`、`/together-listen`)，自带 `/health`、`/status`、`/together/status`、`/test`、`/together/test`。
- **多房间授权码分房**：通过 `AUTH_CODES` 或管理页维护多个独立的 2 人房间，不同 6 位授权码进入不同房间且完全隔离。
- **常驻可靠性增强**：
  - 心跳超时自动清理僵尸连接，防止断网后长期 `503 Room Full`；
  - 同一设备（`senderId`）重连自动无缝顶号，不报 `DUPLICATE_CLIENT`、不误触发 `SESSION_RESET`；
  - 空房自动归零，下次入房不残留旧歌单；
  - `TRUST_PROXY=true` 时仅信任私网/回环/Docker 网桥发来的转发头进行 IP 限流（每 IP 60 秒内 8 次错误触发 `429`）；
  - 拒绝带 `Origin` 头的网页跨站 WS 握手（`403`）。
- **局域网发现 (`UDP 17862`)**：兼容 `MINERADIO_TOGETHER_V1` 广播发现。
- **极简内网管理页 (`17863`)**：仅允许私网 / Tailscale 地址访问，支持查看在线成员、延迟、当前曲目、显隐/复制授权码、刷新授权码、清空房间与增删房间。
- **完全离线构建**：随包内置 `ws 8.21.3`（`vendor/ws`）及其 MIT 许可证，Docker 构建无需访问 npm registry。

## 快速部署

```bash
cp .env.example .env
# 编辑 .env，填入 6 位数字 AUTH_CODES（留空则首次启动自动随机生成）
docker compose up -d --build --wait
docker compose logs -f
```

## Nginx 反代示例（挂载到现有 HTTPS 入口）

```nginx
location = /together {
    proxy_pass http://127.0.0.1:17861/together;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
    proxy_request_buffering off;
}
location = /together/ { return 308 /together; }
location = /together/test {
    proxy_pass http://127.0.0.1:17861/test;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
}
location = /together/status {
    proxy_pass http://127.0.0.1:17861/status;
}
location = /status {
    proxy_pass http://127.0.0.1:17861/status;
}
```

请勿将管理端口 `17863` 反代到公网。

## 客户端连接方式

- **公网 / 外网 WSS**：在「IP / 域名」栏填 `wss://你的域名/together`，端口栏填对应 HTTPS 端口（如 `443` 或 `18080`），填入 6 位授权码后加入。
- **局域网 / Tailscale 直连 TCP**：在「IP / 域名」栏填 NAS 的局域网或 Tailscale IP，端口栏填 `17861`，填入 6 位授权码后加入。

## 本地测试

```bash
node --test test/e2e.test.cjs
```
