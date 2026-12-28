# 糖迹 · 血糖手记

给一个人用的血糖与饮食记录应用：每天四次（起床空腹、早餐后 2 小时、午餐后 2 小时、晚餐后 2 小时），记下血糖值、测量时间和每餐吃了什么，并在趋势页生成可打印的统计报告。

移动端优先的 PWA：手机上可以添加到主屏幕，像普通 App 一样打开使用；也可以部署在自己的服务器上，通过 Docker 运行。

## 功能

- **今日**：日期牌 + 四个时点卡片（一天之脊）。点「记录」填血糖值、测量日期时间（默认当前时间，可改）、餐食、备注；已记录的可以点开修改或删除。可以切到前一天补录。
- **记录**：按日期倒序分组，可按 全部 / 空腹 / 餐后 筛选，点任意一条编辑。
- **趋势**：7 / 14 / 30 天切换；平均血糖、空腹均值、餐后均值、达标率；每日均值折线图（可切换空腹 / 早餐后 / 午餐后 / 晚餐后，带目标范围带与悬浮提示）；各时点平均条形图。
- **统计报告**：趋势页右上角「统计报告」。一页式报告：概览小结、8 项指标（平均、空腹/餐后均值、达标率、记录次数、监测天数、最高/最低）、每日平均血糖图、各时点统计表、每日明细表、偏高/偏低记录列表（含餐食），支持**打印 / 存为 PDF**（A4，两页左右）。
- **设置**：目标范围（空腹、餐后 2 小时，默认 3.9–6.1 / 4.4–7.8）、修改访问密码、导出 CSV、导出/导入 JSON 备份、载入 14 天示例数据、清空记录、安装到主屏幕。
- **离线**：界面外壳由 Service Worker 缓存；断网时可以打开查看上次同步的数据（只读），恢复后点「重新连接」。
- 数据全部存在你自己的服务器（SQLite），没有第三方请求、没有账号体系，只有一个访问密码。

## 技术栈

- 后端：`server.py`，仅用 Python 3 标准库（`http.server` + `sqlite3`），无 pip 依赖。
- 前端：`static/` 下原生 HTML / CSS / JS，无构建步骤，PWA（manifest + service worker）。
- 认证：单用户访问密码（PBKDF2-SHA256 21 万次迭代），HttpOnly + SameSite=Lax 会话 Cookie，30 天有效；登录失败限速；CSP / X-Frame-Options 等安全响应头。

## 目录结构

```
tangji/
├─ server.py                 后端服务（静态文件 + JSON API）
├─ static/
│  ├─ index.html
│  ├─ style.css
│  ├─ app.js
│  ├─ manifest.webmanifest
│  ├─ sw.js
│  └─ icons/                 PWA 图标
├─ Dockerfile
├─ docker-compose.yml
├─ .env.example
├─ .gitignore
└─ README.md
```

## 快速开始（Docker）

要求：Docker + Docker Compose v2。

```bash
cp .env.example .env        # 按需修改 APP_PORT / APP_PASSWORD 等
docker compose up -d --build
curl http://127.0.0.1:8787/api/health   # {"ok":true}
```

- 不设置 `APP_PASSWORD` 时，首次打开网页会让你自己设置访问密码（至少 6 位）。
- 数据保存在命名卷 `tangji_data`（容器内 `/data/glucose.db`）。备份可以每周在网页里「导出 JSON 备份」，也可以执行：

```bash
docker compose exec tangji python -c "import sqlite3; s=sqlite3.connect('/data/glucose.db'); d=sqlite3.connect('/backup.db'); s.backup(d)"
```

- 容器以非 root 用户运行，根文件系统只读，仅 `/data` 与 `/tmp` 可写。若改成宿主机目录挂载（`./data:/data`），需要 `chown -R 100:101 data`。

## 反向代理 + HTTPS

把 `.env` 里的 `APP_BIND` 改成 `127.0.0.1`，`COOKIE_SECURE=1`，然后前面放 Caddy / Nginx。

Caddy（自动证书，最省事）：

```caddyfile
tangji.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Nginx：

```nginx
server {
    listen 443 ssl http2;
    server_name tangji.example.com;
    # ssl_certificate / ssl_certificate_key ...
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

> 务必保留 `Host` 与 `X-Forwarded-Proto`。应用会检查写请求的 `Origin` 是否与 `Host` 一致（防 CSRF），并根据 `X-Forwarded-Proto=https` 给会话 Cookie 加 `Secure`。部署到 HTTPS 域名后，手机浏览器即可「安装应用 / 添加到主屏幕」，Service Worker 离线缓存也才完整可用。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `APP_PORT`（compose） | `8787` | 宿主机对外端口 |
| `APP_BIND`（compose） | `0.0.0.0` | 宿主机监听地址，反代后改 `127.0.0.1` |
| `APP_PASSWORD` | 空 | 固定访问密码（至少 6 位）；为空则首次打开时自行设置 |
| `COOKIE_SECURE` | `0` | 设为 `1` 时会话 Cookie 强制带 Secure（HTTPS 反代后启用） |
| `PORT` / `DATA_DIR` / `HOST` | `8000` / `/data` / `0.0.0.0` | 容器内监听端口、数据目录、监听地址 |

## 忘记密码

```bash
docker compose exec tangji python -c "import sqlite3; c=sqlite3.connect('/data/glucose.db'); c.execute(\"DELETE FROM meta WHERE key='password'\"); c.execute('DELETE FROM sessions'); c.commit()"
docker compose restart tangji
```

之后再次打开网页会进入「设置访问密码」。如果用的是 `APP_PASSWORD` 环境变量，则修改 `.env` 后 `docker compose up -d` 即可。

## 使用小贴士

- 第一次使用：打开站点 → 设置访问密码 → 设置里确认目标范围（默认是普通成人参考范围，请按医生给你的控制目标调整）→ 今日开始记录。
- 记录表单默认填入**当前日期和时间**，保存前可以改；餐后三个时点必须填写「这一餐吃了什么」，空腹时点是可选备注。
- 想先看效果：设置 →「载入 14 天示例数据」（会覆盖现有记录，可随时清空）。
- 统计报告：趋势 → 右上角「统计报告」→ 右上角「打印 / 存为 PDF」。手机上会调起系统打印面板，选择「存储为 PDF」即可。

## 数据与隐私

- 所有数据只存在你部署的服务器数据库里；应用不加载任何外部脚本、字体或统计。
- 浏览器本地会缓存一份最近同步的数据（localStorage），用于离线查看；退出登录时会清除。
- 本应用仅用于个人记录与自我管理，不能替代医生的诊断、检查和用药建议。

## 本地运行

```bash
APP_PASSWORD=test1234 DATA_DIR=./data PORT=8899 python server.py
# 打开 http://127.0.0.1:8899
```

依赖：Python 3.10+（开发时用 3.12 / 3.13 验证，无第三方包）。

> AI生成
