# Chronicle 在线访问第一阶段

电脑上的 Node 服务和 SQLite 是唯一权威数据源。手机浏览器先验证合成库的安全连通性。通过后再把 Android 三栏改接同源 Node 接口。Java、WebView、现有构建和手机本地库保持现行方式。离线阅读缓存与待提交草稿另立需求，正式服务器继续校验每次提交的修订。手机缓存不能覆盖服务器库。

## 手动配置前提

需要已有 Cloudflare 账号、Cloudflare 管理的域名，以及可以配置该域名和 Zero Trust 应用的权限。确认公司网络允许访问测试子域名。家中 Windows 电脑、Node 服务和连接器在联调期间需在线。当前没有真实公司网络、移动网络或 Clash 测试结果。

Windows x64 连接器已通过官方 Release 摘要核验并放在当前用户的 `%LOCALAPPDATA%/Chronicle/Tools/cloudflared.exe`，验证运行版本 2026.11.2。首次联调使用前台进程。需要另装时使用官方下载页。 [Windows 下载](https://developers.cloudflare.com/tunnel/downloads/)

## 账户、域名和白名单由用户配置

1. 登录 Cloudflare 控制台，选定一个专用于合成联调的子域名，例如 `chronicle-test.example.net`。在 Zero Trust → Access controls → Applications 添加 Self-hosted 应用，覆盖该主机的全部路径。选已有身份源，或启用 One-time PIN。建立一条 Allow 策略，Include 选择 Emails，逐个输入明确批准的邮箱。省略广泛 Allow，删除 Bypass 和 Everyone。其余身份由默认拒绝处理。复制应用 Additional settings 的 Application Audience (AUD) Tag，并记录团队域名的首段。先保存应用和策略。 [Cloudflare 自托管应用](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) · [一次性验证码](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)
2. 在独立 worktree 的 PowerShell 中按下方模板填入自己的主机、团队、AUD 和邮箱，运行探针。它始终生成临时合成 SQLite 库；原 V9.2 服务运行端口和资料目录无需更改。探针端口固定为本示例的 `4181`，合成后端另用自动分配的 loopback 端口。留着此终端。
3. 在 Networking → Tunnels 创建一个远程管理的 named Tunnel。只在已创建并核对第 1 步策略后，为同一子域名新增 Published application route，服务选 HTTP，地址 `127.0.0.1:4181`。Origin/Access 设置开启 **Protect with Access** 并指定同一 Team Name 和 AUD。保留来自浏览器的 Host。核对该探针没有其他路由，在缓存规则中给该测试主机设 Bypass cache。路由器和防火墙无需新增入站转发。 [Tunnel 设置](https://developers.cloudflare.com/tunnel/get-started/) · [Protect with Access](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)
4. 将控制台提供的连接器 token 放到仓库外仅自己可读的文件。另开 PowerShell，运行下面的连接器命令。无需发给 Codex token、真实邮箱、AUD、域名或私密 URL。不要将 token 作为命令行文字或保存在 Git。 [token-file 参数](https://developers.cloudflare.com/tunnel/reference/run-parameters/#token-file)

```powershell
npm ci
$env:CHRONICLE_PROBE_HOST = 'chronicle-test.example.net'
$env:CHRONICLE_PROBE_TEAM = '<团队名，不含域名后缀>'
$env:CHRONICLE_PROBE_AUD = '<Access 应用 AUD>'
$env:CHRONICLE_PROBE_EMAILS = 'approved@example.net'
$env:CHRONICLE_PROBE_PORT = '4181'
node online/probe.mjs
```

在第二个终端运行，路径由自己填写：

```powershell
& "$env:LOCALAPPDATA/Chronicle/Tools/cloudflared.exe" tunnel run --token-file '<仓库外的 token 文件路径>'
```

## 手机验收

- 手机无痕窗口访问已配置的 HTTPS 主机，应先显示 Access 登录界面。先确认未授权账户被拒绝，再用白名单身份登录。记录公司 Wi-Fi 和移动数据下的读取耗时与结果，按公司策略测试 Clash 共存。
- 输入合成文字并选择一张无个人内容的测试图片。保存后点「读取服务器」，确认图片可见。从家中电脑打开同一测试域名，核对手机保存内容；再从电脑保存合成文字，手机读取确认。
- 两端读同一版本，电脑先保存，再在手机尝试保存旧草稿，预期提示冲突并保留输入。切换飞行模式，验证失败提示和草稿仍在，恢复后点「读取服务器」。Access 会话过期时在另一标签页重新登录，回原页读取以保留未提交草稿。
- 若只能登录但无法读取，记下错误状态、网络类型和时间；优先核对连接器、域名、Host、Team 和 AUD。若两种网络均不可达，停止扩展，留待选用已有授权的私网通道或更换测试网络。兼容性无法预先承诺。
- 结束后在两个终端分别按 Ctrl+C。临时合成服务重启时会生成新样本。移除测试路由和不再需要的 token 由账户持有人在控制台进行。

## 当前服务范围

仅允许受认证的测试页面、脚本、单条固定的合成知识正文与其附件接口。JWT 由预配置团队的官方签名密钥校验，检查 RS256、issuer、AUD、期限和应用 token 类型，然后比对明确的邮箱白名单。写入额外要求精确的 HTTPS Origin，验证类型和大小。浏览器请求的认证与转发头不传给内层 Node，所有探针响应禁止共享缓存。普通桌面和管理路由、历史时空、导出和维护端点留在探针之外。现有 Node 的 SQLite 事务、附件授权和 revision 检查处理合成写入。 [Access JWT 验证](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)

正式移动页面仍需审查同源读写契约、`metadataVersion`、草稿保留、Access 会话和路由权限。若随后封装 APK，远程浏览器上下文保持独立，现有 JavaScript 原生桥只给本地可信资源使用。取得手机闭环结果并由技术总监审查后再推进。正式资料接入另需用户明确确认。
